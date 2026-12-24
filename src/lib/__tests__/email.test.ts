import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resendMock } = vi.hoisted(() => ({
  resendMock: { getResend: vi.fn() },
}));

vi.mock('../resend', () => resendMock);

import {
  sendBookingConfirmationEmail,
  sendBookingRequestEmails,
  sendCancellationEmails,
  sendRequestClosedEmail,
} from '../email';

const send = vi.fn();
const resendInstance = { emails: { send } };

const data = {
  bookingId: 'booking-123',
  buyerEmail: 'buyer@example.com',
  buyerName: 'Buyer User',
  sellerEmail: 'seller@example.com',
  sellerName: 'Seller User',
  listingTitle: 'Sunlit Photography Studio',
  slotStart: '2026-08-01T10:00:00.000Z',
  slotEnd: '2026-08-01T12:00:00.000Z',
  timeZone: 'Asia/Manila',
  amountCents: 8500,
};

const cancellationData = {
  ...data,
  cancelledBy: 'buyer' as const,
};

beforeEach(() => {
  delete process.env.FROM_EMAIL;
  resendMock.getResend.mockReset();
  send.mockReset();
  send.mockResolvedValue({ data: { id: 'email-id' }, error: null });
});

describe('sendBookingConfirmationEmail', () => {
  it('returns false without sending when RESEND_API_KEY is not configured', async () => {
    resendMock.getResend.mockReturnValue(null);

    await expect(sendBookingConfirmationEmail(data)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('returns true when both emails are accepted', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await expect(sendBookingConfirmationEmail(data)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends to the buyer and seller with the default from address and per-recipient idempotency keys', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendBookingConfirmationEmail(data);

    expect(send).toHaveBeenCalledTimes(2);
    const [buyerCall, sellerCall] = send.mock.calls;
    expect(buyerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'buyer@example.com',
      subject: 'Booking confirmed: Sunlit Photography Studio',
    });
    expect(buyerCall[1]).toEqual({ idempotencyKey: 'booking-confirmation-buyer-booking-123' });
    expect(sellerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'seller@example.com',
      subject: 'Booking confirmed: Sunlit Photography Studio',
    });
    expect(sellerCall[1]).toEqual({ idempotencyKey: 'booking-confirmation-seller-booking-123' });
  });

  it('uses FROM_EMAIL env var when set', async () => {
    process.env.FROM_EMAIL = 'noreply@quickreserve.dev';
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendBookingConfirmationEmail(data);

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].from).toBe('noreply@quickreserve.dev');
  });

  it('throws when the buyer send returns an error', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'from address rejected', statusCode: 403, name: 'invalid_from_address' },
      })
      .mockResolvedValueOnce({ data: { id: 'email-id' }, error: null });

    await expect(sendBookingConfirmationEmail(data)).rejects.toThrow('buyer confirmation email');
  });

  it('throws when the seller send returns an error', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({ data: { id: 'email-id' }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'quota exceeded', statusCode: 429, name: 'rate_limit_exceeded' },
      });

    await expect(sendBookingConfirmationEmail(data)).rejects.toThrow('seller confirmation email');
  });

  it('includes booking details in the email bodies', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendBookingConfirmationEmail(data);

    const [buyerCall, sellerCall] = send.mock.calls;
    const buyerHtml = buyerCall[0].html as string;
    expect(buyerHtml).toContain('Sunlit Photography Studio');
    expect(buyerHtml).toContain('$85.00');
    expect(buyerHtml).toContain('booking-123');
    expect(buyerHtml).toContain('Aug 1, 2026');
    const sellerHtml = sellerCall[0].html as string;
    expect(sellerHtml).toContain('New booking');
    expect(sellerHtml).toContain('Sunlit Photography Studio');
  });
});

describe('sendCancellationEmails', () => {
  it('returns false without sending when RESEND_API_KEY is not configured', async () => {
    resendMock.getResend.mockReturnValue(null);

    await expect(sendCancellationEmails(cancellationData)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('returns true when both emails are accepted', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await expect(sendCancellationEmails(cancellationData)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends to the buyer and seller with per-recipient cancellation idempotency keys', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendCancellationEmails(cancellationData);

    expect(send).toHaveBeenCalledTimes(2);
    const [buyerCall, sellerCall] = send.mock.calls;
    expect(buyerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'buyer@example.com',
      subject: 'Booking cancelled: Sunlit Photography Studio',
    });
    expect(buyerCall[1]).toEqual({
      idempotencyKey: 'booking-cancellation-buyer-booking-123',
    });
    expect(sellerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'seller@example.com',
      subject: 'Booking cancelled: Sunlit Photography Studio',
    });
    expect(sellerCall[1]).toEqual({
      idempotencyKey: 'booking-cancellation-seller-booking-123',
    });
  });

  it('throws when the buyer send returns an error', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'from address rejected', statusCode: 403, name: 'invalid_from_address' },
      })
      .mockResolvedValueOnce({ data: { id: 'email-id' }, error: null });

    await expect(sendCancellationEmails(cancellationData)).rejects.toThrow(
      'buyer cancellation email'
    );
  });

  it('throws when the seller send returns an error', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({ data: { id: 'email-id' }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'quota exceeded', statusCode: 429, name: 'rate_limit_exceeded' },
      });

    await expect(sendCancellationEmails(cancellationData)).rejects.toThrow(
      'seller cancellation email'
    );
  });

  it('tells each party who cancelled in the email bodies', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendCancellationEmails(cancellationData);

    const [buyerCall, sellerCall] = send.mock.calls;
    expect(buyerCall[0].html).toContain('was cancelled');
    expect(buyerCall[0].html).toContain('Sunlit Photography Studio');
    expect(buyerCall[0].html).toContain('booking-123');
    expect(sellerCall[0].html).toContain('The buyer cancelled their booking');
  });

  it('reflects a seller-initiated cancellation in the bodies', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);

    await sendCancellationEmails({ ...cancellationData, cancelledBy: 'seller' });

    const [buyerCall, sellerCall] = send.mock.calls;
    expect(buyerCall[0].html).toContain('The space owner cancelled your booking');
    expect(sellerCall[0].html).toContain('You cancelled the booking');
  });
});

const requestData = { ...data, respondBy: '2026-07-30T18:30:00.000Z' };

const rejected = (message: string) => ({
  data: null,
  error: { message, statusCode: 422, name: 'validation_error' },
});

describe('sendBookingRequestEmails', () => {
  beforeEach(() => resendMock.getResend.mockReturnValue(resendInstance));

  it('returns false without sending when RESEND_API_KEY is not configured', async () => {
    resendMock.getResend.mockReturnValue(null);

    await expect(sendBookingRequestEmails(requestData)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends to the buyer and seller with per-recipient idempotency keys', async () => {
    await expect(sendBookingRequestEmails(requestData)).resolves.toBe(true);

    expect(send).toHaveBeenCalledTimes(2);
    const [buyerCall, sellerCall] = send.mock.calls;
    expect(buyerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'buyer@example.com',
      subject: 'Booking request sent: Sunlit Photography Studio',
    });
    expect(buyerCall[1]).toEqual({ idempotencyKey: 'booking-request-buyer-booking-123' });
    expect(sellerCall[0]).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'seller@example.com',
      subject: 'New booking request: Sunlit Photography Studio',
    });
    expect(sellerCall[1]).toEqual({ idempotencyKey: 'booking-request-seller-booking-123' });
  });

  it.each(['html', 'text'])('tells the buyer about the hold in the %s body', async (part) => {
    await sendBookingRequestEmails(requestData);

    const body = send.mock.calls[0][0][part] as string;
    expect(body).toContain(
      'There is a hold on your card for $85.00. You will be charged only if the host accepts.'
    );
    expect(body).toMatch(/The host has until Jul 31, 2026, 2:30 AM GMT\+8 to respond\./);
    expect(body).toContain('booking-123');
  });

  it.each(['html', 'text'])('tells the seller the deadline in the %s body', async (part) => {
    await sendBookingRequestEmails(requestData);

    const body = send.mock.calls[1][0][part] as string;
    expect(body).toMatch(
      /Accept or decline it from your seller dashboard by Jul 31, 2026, 2:30 AM GMT\+8\./
    );
    expect(body).toContain('booking-123');
  });

  it('escapes names and titles in the HTML', async () => {
    await sendBookingRequestEmails({
      ...requestData,
      buyerName: '<b>Buyer</b>',
      sellerName: '<b>Seller</b>',
      listingTitle: '<script>x</script>',
    });

    for (const [message] of send.mock.calls) {
      expect(message.html).not.toMatch(/<b>|<script>/);
      expect(message.html).toContain('&lt;script&gt;');
    }
  });

  it.each([
    ['buyer', 0],
    ['seller', 1],
  ])('throws a redacted error when the %s send fails', async (party, failing) => {
    for (let i = 0; i < 2; i += 1) {
      send.mockResolvedValueOnce(
        i === failing ? rejected(`rejected ${party}@example.com`) : { data: { id: 'x' }, error: null }
      );
    }

    const error = await sendBookingRequestEmails(requestData).catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`${party} request email`);
    expect((error as Error).message).not.toContain('@example.com');
  });
});

describe('sendRequestClosedEmail', () => {
  beforeEach(() => resendMock.getResend.mockReturnValue(resendInstance));

  it('returns false without sending when RESEND_API_KEY is not configured', async () => {
    resendMock.getResend.mockReturnValue(null);

    await expect(sendRequestClosedEmail({ ...data, reason: 'declined' })).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [
      'declined' as const,
      "The host couldn't accept your request. Your card was not charged and the hold will be released.",
    ],
    [
      'expired' as const,
      "The host didn't respond in time. Your card was not charged and the hold will be released.",
    ],
    [
      'payment_failed' as const,
      "We couldn't complete the payment in time. Your card was not charged and the hold will be released.",
    ],
  ])('emails the buyer when the reason is %s', async (reason, message) => {
    await expect(sendRequestClosedEmail({ ...data, reason })).resolves.toBe(true);

    const [email, options] = send.mock.calls[0];
    expect(email).toMatchObject({
      from: 'onboarding@resend.dev',
      to: 'buyer@example.com',
      subject: 'Booking request closed: Sunlit Photography Studio',
    });
    expect(email.text).toContain(message);
    expect(email.html).toContain(message.replace("'", '&#39;'));
    expect(options).toEqual({ idempotencyKey: 'booking-request-closed-booking-123' });
  });

  it.each(['declined', 'expired'] as const)(
    'emails only the buyer when the reason is %s',
    async (reason) => {
      await sendRequestClosedEmail({ ...data, reason });

      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  describe('when the reason is payment_failed', () => {
    const unpaid = { ...data, reason: 'payment_failed' as const };

    it('also emails the seller, with their own idempotency key', async () => {
      await expect(sendRequestClosedEmail(unpaid)).resolves.toBe(true);

      expect(send).toHaveBeenCalledTimes(2);
      const [buyerCall, sellerCall] = send.mock.calls;
      expect(buyerCall[0]).toMatchObject({ to: 'buyer@example.com' });
      expect(buyerCall[1]).toEqual({ idempotencyKey: 'booking-request-closed-booking-123' });
      expect(sellerCall[0]).toMatchObject({
        from: 'onboarding@resend.dev',
        to: 'seller@example.com',
        subject: 'Booking not confirmed: Sunlit Photography Studio',
      });
      expect(sellerCall[1]).toEqual({
        idempotencyKey: 'booking-request-unpaid-seller-booking-123',
      });
    });

    it('tells the seller the booking is not confirmed', async () => {
      await sendRequestClosedEmail(unpaid);

      const { text, html } = send.mock.calls[1][0];
      expect(text).toContain(
        "You accepted Buyer User's request, but the payment couldn't be completed, so the booking is not confirmed. The buyer was not charged."
      );
      expect(html).toContain(
        'You accepted Buyer User&#39;s request, but the payment couldn&#39;t be completed, so the booking is not confirmed. The buyer was not charged.'
      );
      expect(text).toContain('booking-123');
    });

    it('escapes the buyer name in the seller email', async () => {
      await sendRequestClosedEmail({ ...unpaid, buyerName: '<script>x</script>' });

      const { html } = send.mock.calls[1][0];
      expect(html).not.toContain('<script>');
      expect(html).toContain('&lt;script&gt;');
    });

    it.each([
      ['buyer', 0],
      ['seller', 1],
    ])('sends both, then throws a redacted error when the %s send fails', async (party, failing) => {
      for (let i = 0; i < 2; i += 1) {
        send.mockResolvedValueOnce(
          i === failing
            ? rejected(`rejected ${party}@example.com`)
            : { data: { id: 'x' }, error: null }
        );
      }

      const error = await sendRequestClosedEmail(unpaid).catch((e: Error) => e);

      expect(send).toHaveBeenCalledTimes(2);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(party);
      expect((error as Error).message).not.toContain('@example.com');
    });
  });

  describe('when the reason is payment_refunded', () => {
    const refunded = { ...data, reason: 'payment_refunded' as const };

    it('emails the buyer and the seller, each with their own idempotency key', async () => {
      await expect(sendRequestClosedEmail(refunded)).resolves.toBe(true);

      expect(send).toHaveBeenCalledTimes(2);
      const [buyerCall, sellerCall] = send.mock.calls;
      expect(buyerCall[0]).toMatchObject({
        to: 'buyer@example.com',
        subject: 'Booking request closed: Sunlit Photography Studio',
      });
      expect(buyerCall[1]).toEqual({ idempotencyKey: 'booking-request-refunded-buyer-booking-123' });
      expect(sellerCall[0]).toMatchObject({
        to: 'seller@example.com',
        subject: 'Booking not confirmed: Sunlit Photography Studio',
      });
      expect(sellerCall[1]).toEqual({ idempotencyKey: 'booking-request-refunded-seller-booking-123' });
    });

    it('tells both about the refund and never says the card was not charged', async () => {
      await sendRequestClosedEmail(refunded);

      const [buyer, seller] = send.mock.calls.map(([email]) => email);
      expect(buyer.text).toContain(
        "Your payment didn't reach us in time, so the booking is not confirmed. We are refunding the full amount to your card."
      );
      expect(seller.text).toContain(
        "You accepted Buyer User's request, but the payment didn't reach us in time, so the booking is not confirmed. The buyer is being refunded in full."
      );
      for (const { text, html } of [buyer, seller]) {
        expect(`${text} ${html}`).not.toMatch(/not charged/i);
      }
    });
  });

  it('throws a redacted error when the send fails', async () => {
    send.mockResolvedValueOnce(rejected('rejected buyer@example.com'));

    const error = await sendRequestClosedEmail({ ...data, reason: 'expired' }).catch(
      (e: Error) => e
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('request closed email');
    expect((error as Error).message).not.toContain('@example.com');
  });
});

describe('times in emails', () => {
  beforeEach(() => resendMock.getResend.mockReturnValue(resendInstance));
  afterEach(() => vi.restoreAllMocks());

  const slot = {
    ...data,
    slotStart: '2026-12-28T02:00:00Z',
    slotEnd: '2026-12-28T04:00:00Z',
  };

  const row = (label: string, value: string) =>
    new RegExp(`>${label}</td>\\s*<td[^>]*>${value.replace('+', '\\+')}</td>`);

  it.each([
    ['confirmation', () => sendBookingConfirmationEmail(slot)],
    ['cancellation', () => sendCancellationEmails({ ...slot, cancelledBy: 'buyer' })],
    [
      'request',
      () => sendBookingRequestEmails({ ...slot, respondBy: '2026-12-27T02:00:00Z' }),
    ],
    ['request closed', () => sendRequestClosedEmail({ ...slot, reason: 'payment_failed' })],
  ])('shows venue time with its zone in the %s emails', async (_name, sendEmails) => {
    await sendEmails();

    expect(send).toHaveBeenCalledTimes(2);
    for (const [message] of send.mock.calls) {
      expect(message.html).toMatch(row('Start', 'Dec 28, 2026, 10:00 AM GMT+8'));
      expect(message.html).toMatch(row('End', 'Dec 28, 2026, 12:00 PM GMT+8'));
      expect(`${message.html} ${message.text}`).not.toContain('UTC');
    }
  });

  it("uses the listing's own zone", async () => {
    await sendBookingConfirmationEmail({
      ...slot,
      slotStart: '2026-12-28T15:00:00Z',
      timeZone: 'America/New_York',
    });

    expect(send.mock.calls[0][0].html).toMatch(row('Start', 'Dec 28, 2026, 10:00 AM GMT-5'));
  });

  it('writes a plain space where ICU puts a narrow no-break space', async () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function () {
      return { format: () => '10:00\u202fAM' } as unknown as Intl.DateTimeFormat;
    });

    await sendBookingRequestEmails({ ...slot, respondBy: '2026-12-27T02:00:00Z' });

    for (const [message] of send.mock.calls) {
      expect(message.html).toContain('10:00 AM');
      expect(`${message.html} ${message.text}`).not.toContain('\u202f');
    }
  });
});

describe('email logging', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps recipient emails out of the sent log entries', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await sendBookingConfirmationEmail(data);
    await sendCancellationEmails(cancellationData);
    await sendBookingRequestEmails(requestData);
    await sendRequestClosedEmail({ ...data, reason: 'expired' });

    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('email.booking_confirmation_sent');
    expect(logged).toContain('email.booking_cancellation_sent');
    expect(logged).toContain('email.booking_request_sent');
    expect(logged).toContain('email.booking_request_closed_sent');
    expect(logged).not.toContain('buyer@example.com');
    expect(logged).not.toContain('seller@example.com');
  });

  it('redacts addresses from thrown Resend error messages, which reach logs', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'Invalid to address buyer@example.com', statusCode: 422, name: 'validation_error' },
      })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'Bounced: <seller@example.com>', statusCode: 422, name: 'validation_error' },
      });

    const error = await sendCancellationEmails(cancellationData).catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('buyer cancellation email');
    expect((error as Error).message).not.toContain('@example.com');
  });

  it('redacts addresses from thrown confirmation errors too', async () => {
    resendMock.getResend.mockReturnValue(resendInstance);
    send
      .mockResolvedValueOnce({ data: { id: 'x' }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'rejected seller@example.com', statusCode: 422, name: 'validation_error' },
      });

    const error = await sendBookingConfirmationEmail(data).catch((e: Error) => e);

    expect((error as Error).message).toContain('seller confirmation email');
    expect((error as Error).message).not.toContain('@example.com');
  });
});

describe('when the resend.dev test sender refuses a recipient', () => {
  const refused = {
    data: null,
    error: {
      message: 'You can only send testing emails to your own email address (owner@example.com).',
      statusCode: 403,
      name: 'validation_error',
    },
  };
  const accepted = { data: { id: 'x' }, error: null };

  beforeEach(() => resendMock.getResend.mockReturnValue(resendInstance));
  afterEach(() => vi.restoreAllMocks());

  it('returns false instead of throwing', async () => {
    send.mockResolvedValueOnce(refused).mockResolvedValueOnce(accepted);

    await expect(sendBookingConfirmationEmail(data)).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('recognises the test sender with a display name', async () => {
    process.env.FROM_EMAIL = 'Quick Reserve <onboarding@resend.dev>';
    send.mockResolvedValueOnce(accepted).mockResolvedValueOnce(refused);

    await expect(sendBookingConfirmationEmail(data)).resolves.toBe(false);
  });

  it('still throws when the other send fails for another reason', async () => {
    send.mockResolvedValueOnce(refused).mockResolvedValueOnce({
      data: null,
      error: { message: 'too many requests', statusCode: 429, name: 'rate_limit_exceeded' },
    });

    await expect(sendBookingConfirmationEmail(data)).rejects.toThrow('seller confirmation');
  });

  it('still throws for the same error from a custom sender', async () => {
    process.env.FROM_EMAIL = 'bookings@example.com';
    send.mockResolvedValueOnce(refused).mockResolvedValueOnce(accepted);

    await expect(sendBookingConfirmationEmail(data)).rejects.toThrow('buyer confirmation');
  });

  it('logs the refusal without any address, and does not log the emails as sent', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((line) => void lines.push(String(line)));
    }
    send.mockResolvedValueOnce(refused).mockResolvedValueOnce(accepted);

    await sendBookingConfirmationEmail(data);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      level: 'warn',
      event: 'email.recipient_refused',
      meta: { bookingId: 'booking-123', label: 'buyer confirmation' },
    });
    expect(lines[0]).not.toContain('@');
  });
});
