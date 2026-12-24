import { getResend } from './resend';
import { log } from './log';
import { escapeHtml, renderBookingEmail } from './emailTemplate';

export interface BookingConfirmationEmailData {
  bookingId: string;
  buyerEmail: string;
  buyerName: string;
  sellerEmail: string;
  sellerName: string;
  listingTitle: string;
  slotStart: string;
  slotEnd: string;
  /** IANA time zone of the venue. */
  timeZone: string;
  amountCents: number;
}

export interface BookingCancellationEmailData extends BookingConfirmationEmailData {
  cancelledBy: 'buyer' | 'seller';
}

const DEFAULT_FROM_EMAIL = 'onboarding@resend.dev';

/**
 * Resend's shared test sender delivers only to the Resend account's own
 * address and answers 403 for anyone else. Retrying cannot change that. From
 * any other sender, the same error means the domain is not verified yet.
 */
function isRefusedByTestSender(
  from: string,
  error: { name: string; statusCode: number | null }
): boolean {
  return (
    /@resend\.dev>?$/i.test(from) && error.name === 'validation_error' && error.statusCode === 403
  );
}

/**
 * Resend error messages can echo the recipient address, and the errors thrown
 * here end up in log lines. Strip anything address-shaped before it does.
 */
function redactEmails(message: string): string {
  return message.replace(/[^\s<>"',;()]+@[^\s<>"',;()]+/g, '[redacted-email]');
}

function formatAmount(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}

/**
 * Venue time with its zone, e.g. `Dec 28, 2026, 10:00 AM GMT+8`. Some ICU
 * versions put a narrow no-break space before AM and PM.
 */
function formatVenueTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
    timeZone,
  })
    .format(new Date(iso))
    .replace(/\u202f/g, ' ');
}

type BookingRows = [label: string, value: string][];

function slotRows(data: BookingConfirmationEmailData, options: { total: boolean }): BookingRows {
  return [
    ['Listing', data.listingTitle],
    ['Start', formatVenueTime(data.slotStart, data.timeZone)],
    ['End', formatVenueTime(data.slotEnd, data.timeZone)],
    ...(options.total ? ([['Total', formatAmount(data.amountCents)]] as BookingRows) : []),
    ['Booking ref', data.bookingId],
  ];
}

function boldTitle(data: BookingConfirmationEmailData): string {
  return `<strong>${escapeHtml(data.listingTitle)}</strong>`;
}

/** The request emails put each sentence in its own escaped paragraph. */
function paragraphsHtml(paragraphs: string[]): string {
  return paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join('');
}

interface OutgoingEmail {
  /** Names the email in the error thrown when it fails, e.g. `buyer request`. */
  label: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}

/**
 * Send every message, then throw the first failure in list order. All sends
 * are attempted first so one failure never stops the other email going out.
 * Returns `false`, logged and non-fatal, when RESEND_API_KEY is not configured
 * or when Resend's test sender cannot deliver to a recipient.
 */
async function sendAll(
  messages: OutgoingEmail[],
  sent: { event: string; meta: Record<string, unknown> },
  bookingId: string
): Promise<boolean> {
  const resend = getResend();
  if (!resend) {
    log('warn', 'email.resend_unconfigured', { bookingId });
    return false;
  }

  const from = process.env.FROM_EMAIL || DEFAULT_FROM_EMAIL;
  const results = await Promise.all(
    messages.map(({ to, subject, html, text, idempotencyKey }) =>
      resend.emails.send({ from, to, subject, html, text }, { idempotencyKey })
    )
  );

  let refused = false;
  results.forEach(({ error }, index) => {
    if (!error) {
      return;
    }
    const { label } = messages[index];
    if (!isRefusedByTestSender(from, error)) {
      throw new Error(`Failed to send ${label} email: ${redactEmails(error.message)}`);
    }
    refused = true;
    log('warn', 'email.recipient_refused', { bookingId, label });
  });

  if (refused) {
    return false;
  }

  log('info', sent.event, { bookingId, ...sent.meta });
  return true;
}

/**
 * Send booking confirmation emails to both the Buyer and the Seller via
 * Resend. The two recipients get distinct messages: the Buyer a confirmation,
 * the Seller a "new booking" notice.
 *
 * Returns `true` when both emails were accepted by Resend, `false` when
 * RESEND_API_KEY is not configured or the test sender cannot deliver to a
 * recipient (logged; retrying cannot fix either).
 *
 * Throws when a Resend API call itself fails — that is a transient condition
 * worth surfacing as a non-2xx so Stripe retries and the send gets another
 * attempt (deduped by the per-recipient idempotency keys below).
 */
export async function sendBookingConfirmationEmail(
  data: BookingConfirmationEmailData
): Promise<boolean> {
  const subject = `Booking confirmed: ${data.listingTitle}`;
  const rows = slotRows(data, { total: true });

  // Per-recipient idempotency keys derived from the booking id: if a webhook
  // replay re-enters this function after the first attempt already sent one or
  // both emails (e.g. the seller send threw after the buyer send succeeded),
  // Resend dedupes the repeat sends instead of delivering a second email.
  return sendAll(
    [
      {
        label: 'buyer confirmation',
        to: data.buyerEmail,
        subject,
        html: renderBookingEmail({
          heading: 'Booking confirmed',
          name: data.buyerName,
          introHtml: `<p>Your booking for ${boldTitle(data)} is confirmed.</p>`,
          rows,
          footer:
            'Thank you for booking with Quick Reserve. If you have any questions, contact the space owner.',
        }),
        text: `Your booking for ${data.listingTitle} is confirmed. Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-confirmation-buyer-${data.bookingId}`,
      },
      {
        label: 'seller confirmation',
        to: data.sellerEmail,
        subject,
        html: renderBookingEmail({
          heading: 'New booking',
          name: data.sellerName,
          introHtml: `<p>You have a new booking for ${boldTitle(data)}.</p>`,
          rows,
          footer: 'You can manage this booking from your seller dashboard.',
        }),
        text: `You have a new booking for ${data.listingTitle}. Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-confirmation-seller-${data.bookingId}`,
      },
    ],
    { event: 'email.booking_confirmation_sent', meta: {} },
    data.bookingId
  );
}

/**
 * Send cancellation emails to both the Buyer and the Seller via Resend.
 * Distinct messages per recipient; the cancelledBy flag picks the accurate
 * voice ("you cancelled" vs "the other party cancelled").
 *
 * Follows the same contract as `sendBookingConfirmationEmail`: returns `true`
 * when both emails were accepted, `false` when they cannot be delivered with
 * the current configuration (logged, non-fatal), and throws when a Resend API
 * call fails so the caller can surface a non-2xx. Duplicate sends are deduped by the
 * per-recipient idempotency keys below.
 */
export async function sendCancellationEmails(
  data: BookingCancellationEmailData
): Promise<boolean> {
  const subject = `Booking cancelled: ${data.listingTitle}`;
  const rows = slotRows(data, { total: false });
  const buyerLine =
    data.cancelledBy === 'buyer'
      ? `Your booking for ${boldTitle(data)} was cancelled.`
      : `The space owner cancelled your booking for ${boldTitle(data)}.`;
  const sellerLine =
    data.cancelledBy === 'seller'
      ? `You cancelled the booking for ${boldTitle(data)}.`
      : `The buyer cancelled their booking for ${boldTitle(data)}.`;

  return sendAll(
    [
      {
        label: 'buyer cancellation',
        to: data.buyerEmail,
        subject,
        html: renderBookingEmail({
          heading: 'Booking cancelled',
          name: data.buyerName,
          introHtml: `<p>${buyerLine}</p>`,
          rows,
          footer: 'The slot has been released. If you have any questions, contact the space owner.',
        }),
        text: `Your booking for ${data.listingTitle} was cancelled. Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-cancellation-buyer-${data.bookingId}`,
      },
      {
        label: 'seller cancellation',
        to: data.sellerEmail,
        subject,
        html: renderBookingEmail({
          heading: 'Booking cancelled',
          name: data.sellerName,
          introHtml: `<p>${sellerLine}</p>`,
          rows,
          footer: 'The slot has been released and is available to book again.',
        }),
        text: `A booking for ${data.listingTitle} was cancelled. Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-cancellation-seller-${data.bookingId}`,
      },
    ],
    { event: 'email.booking_cancellation_sent', meta: { cancelledBy: data.cancelledBy } },
    data.bookingId
  );
}

/** The request emails: escaped paragraphs, a Total row and no footer. */
function renderRequestEmail(
  data: BookingConfirmationEmailData,
  content: { heading: string; name: string; paragraphs: string[] }
): string {
  return renderBookingEmail({
    heading: content.heading,
    name: content.name,
    introHtml: paragraphsHtml(content.paragraphs),
    rows: slotRows(data, { total: true }),
    dividerAfterLastRow: true,
  });
}

/**
 * Tell the Buyer that their request was sent and their card has a hold, and
 * the Seller that a request needs an answer by `respondBy`.
 *
 * Same contract as `sendBookingConfirmationEmail`: `true` when both emails
 * were accepted, `false` when the configuration cannot deliver them, throws when
 * a send fails. Repeats are deduped by the per-recipient idempotency keys.
 */
export async function sendBookingRequestEmails(
  data: BookingConfirmationEmailData & { respondBy: string }
): Promise<boolean> {
  const deadline = formatVenueTime(data.respondBy, data.timeZone);
  const buyerParagraphs = [
    `Your request to book ${data.listingTitle} was sent to the host.`,
    `There is a hold on your card for ${formatAmount(data.amountCents)}. You will be charged only if the host accepts.`,
    `The host has until ${deadline} to respond.`,
  ];
  const sellerParagraphs = [
    `${data.buyerName} asked to book ${data.listingTitle}.`,
    `Accept or decline it from your seller dashboard by ${deadline}. If you don't respond by then, the request expires.`,
  ];

  return sendAll(
    [
      {
        label: 'buyer request',
        to: data.buyerEmail,
        subject: `Booking request sent: ${data.listingTitle}`,
        html: renderRequestEmail(data, {
          heading: 'Request sent',
          name: data.buyerName,
          paragraphs: buyerParagraphs,
        }),
        text: `${buyerParagraphs.join(' ')} Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-request-buyer-${data.bookingId}`,
      },
      {
        label: 'seller request',
        to: data.sellerEmail,
        subject: `New booking request: ${data.listingTitle}`,
        html: renderRequestEmail(data, {
          heading: 'New booking request',
          name: data.sellerName,
          paragraphs: sellerParagraphs,
        }),
        text: `${sellerParagraphs.join(' ')} Booking ref: ${data.bookingId}.`,
        idempotencyKey: `booking-request-seller-${data.bookingId}`,
      },
    ],
    { event: 'email.booking_request_sent', meta: {} },
    data.bookingId
  );
}

const REQUEST_CLOSED_MESSAGES = {
  declined:
    "The host couldn't accept your request. Your card was not charged and the hold will be released.",
  expired:
    "The host didn't respond in time. Your card was not charged and the hold will be released.",
  payment_failed:
    "We couldn't complete the payment in time. Your card was not charged and the hold will be released.",
  payment_refunded:
    "Your payment didn't reach us in time, so the booking is not confirmed. We are refunding the full amount to your card.",
};

/** The reasons that follow an accepted request, so the Seller is emailed too. */
const UNCONFIRMED_SELLER_EMAILS = {
  // The buyer was not charged: this email is sent only after the payment
  // intent was cancelled.
  payment_failed: {
    label: 'seller unpaid request',
    outcome:
      "the payment couldn't be completed, so the booking is not confirmed. The buyer was not charged.",
    keyPrefix: 'booking-request-unpaid-seller',
  },
  // The buyer was charged, and this email is sent only after the refund.
  payment_refunded: {
    label: 'seller refunded request',
    outcome:
      "the payment didn't reach us in time, so the booking is not confirmed. The buyer is being refunded in full.",
    keyPrefix: 'booking-request-refunded-seller',
  },
};

/**
 * Tell the Buyer that their request was declined, went unanswered, or was
 * accepted but could not be charged, or was paid too late and is being
 * refunded. When the Seller had accepted it, they are told too, since they are
 * otherwise left expecting a booking.
 *
 * Same contract as `sendBookingRequestEmails`: both emails are sent before
 * either failure is thrown, and repeats are deduped by the idempotency keys.
 */
export async function sendRequestClosedEmail(
  data: BookingConfirmationEmailData & {
    reason: 'declined' | 'expired' | 'payment_failed' | 'payment_refunded';
  }
): Promise<boolean> {
  const message = REQUEST_CLOSED_MESSAGES[data.reason];
  const messages: OutgoingEmail[] = [
    {
      label: 'buyer request closed',
      to: data.buyerEmail,
      subject: `Booking request closed: ${data.listingTitle}`,
      html: renderRequestEmail(data, {
        heading: 'Request closed',
        name: data.buyerName,
        paragraphs: [message],
      }),
      text: `${message} Listing: ${data.listingTitle}. Booking ref: ${data.bookingId}.`,
      // A refund has its own key, so it is never deduped against an earlier closed email.
      idempotencyKey:
        data.reason === 'payment_refunded'
          ? `booking-request-refunded-buyer-${data.bookingId}`
          : `booking-request-closed-${data.bookingId}`,
    },
  ];

  if (data.reason === 'payment_failed' || data.reason === 'payment_refunded') {
    const { label, outcome, keyPrefix } = UNCONFIRMED_SELLER_EMAILS[data.reason];
    const sellerMessage = `You accepted ${data.buyerName}'s request, but ${outcome}`;
    messages.push({
      label,
      to: data.sellerEmail,
      subject: `Booking not confirmed: ${data.listingTitle}`,
      html: renderRequestEmail(data, {
        heading: 'Booking not confirmed',
        name: data.sellerName,
        paragraphs: [sellerMessage],
      }),
      text: `${sellerMessage} Listing: ${data.listingTitle}. Booking ref: ${data.bookingId}.`,
      idempotencyKey: `${keyPrefix}-${data.bookingId}`,
    });
  }

  return sendAll(
    messages,
    { event: 'email.booking_request_closed_sent', meta: { reason: data.reason } },
    data.bookingId
  );
}
