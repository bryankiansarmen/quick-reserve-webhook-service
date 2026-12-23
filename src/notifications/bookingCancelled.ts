import type { SupabaseClient } from '@supabase/supabase-js';

import { loadBookingParties } from '../lib/bookingParties';
import { sendCancellationEmails } from '../lib/email';
import { log } from '../lib/log';

export interface BookingCancelledPayload {
  bookingId: string;
  cancelledBy: 'buyer' | 'seller';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate an untrusted request body. Returns `null` unless `bookingId` is
 * UUID text (any version or variant, either case) and `cancelledBy` is
 * `'buyer'` or `'seller'`.
 */
export function parseBookingCancelledPayload(body: unknown): BookingCancelledPayload | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const { bookingId, cancelledBy } = body as Record<string, unknown>;
  if (typeof bookingId !== 'string' || !UUID_PATTERN.test(bookingId)) {
    return null;
  }
  if (cancelledBy !== 'buyer' && cancelledBy !== 'seller') {
    return null;
  }
  return { bookingId, cancelledBy };
}

/**
 * Assemble the cancellation-email context for a cancelled booking and send it
 * to both the Buyer and the Seller.
 *
 * Called from `POST /notifications/booking-cancelled`, which the Next.js app
 * hits best-effort after a successful cancel. This service is the only
 * component with the service-role key, which is required to resolve the
 * parties' email addresses from auth.users (the Next.js route only holds the
 * anon key, so it cannot).
 *
 * A permanent data gap (missing row or address) is logged by
 * `loadBookingParties` and skipped: the booking is already cancelled and a
 * retry cannot fix it. A transient lookup failure or a Resend API failure
 * throws so the router returns non-2xx; the Next.js app treats a failure as
 * non-fatal (email must never block a cancellation).
 */
export async function handleBookingCancelled(
  payload: BookingCancelledPayload,
  supabase: SupabaseClient
): Promise<void> {
  const { bookingId, cancelledBy } = payload;

  const parties = await loadBookingParties(bookingId, supabase);
  if (!parties) {
    return;
  }

  if (parties.status !== 'cancelled') {
    log('warn', 'notification.booking_not_cancelled', {
      bookingId,
      status: parties.status,
    });
    return;
  }

  const { status: _status, ...emailData } = parties;
  const sent = await sendCancellationEmails({ ...emailData, cancelledBy });

  if (sent) {
    log('info', 'notification.booking_cancelled_email_sent', { bookingId, cancelledBy });
  }
}
