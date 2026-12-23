import type { SupabaseClient } from '@supabase/supabase-js';

import { loadBookingParties } from '../../lib/bookingParties';
import { sendBookingConfirmationEmail } from '../../lib/email';
import { log } from '../../lib/log';

/**
 * Assemble the confirmation email context for a confirmed booking and send it
 * to both the Buyer and the Seller.
 *
 * Called from `handlePaymentIntentSucceeded` on BOTH the fresh-confirmation
 * path and the idempotent replay path: a replay is the retry vehicle when the
 * first attempt's email send threw (Stripe redelivers, booking is already
 * `confirmed`, and the handler re-enters through the idempotent branch).
 * Duplicate sends are deduped by Resend via per-recipient idempotency keys
 * derived from the booking id, so a fully-processed replay produces no
 * duplicate email.
 *
 * A permanent data gap (missing row or address) is logged by
 * `loadBookingParties` and skipped: retrying cannot fix it and would spin
 * Stripe's retry loop uselessly. A transient lookup failure or a Resend API
 * failure throws, so the router returns non-2xx and the replay re-attempts.
 */
export async function sendBookingConfirmation(
  bookingId: string,
  supabase: SupabaseClient
): Promise<void> {
  const parties = await loadBookingParties(bookingId, supabase);
  if (!parties) {
    return;
  }

  const { status: _status, ...emailData } = parties;
  const sent = await sendBookingConfirmationEmail(emailData);

  if (sent) {
    log('info', 'webhook.confirmation_email_sent', { bookingId });
  }
}
