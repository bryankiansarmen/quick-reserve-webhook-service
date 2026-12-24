import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import { loadBookingParties } from '../../lib/bookingParties';
import { sendRequestClosedEmail } from '../../lib/email';
import { log } from '../../lib/log';
import { refundLatePayment } from '../../lib/refundLatePayment';
import { sendBookingConfirmation } from './bookingConfirmed';

interface ConfirmBookingResult {
  outcome: string;
  bookingId: string;
}

/**
 * Handle `payment_intent.succeeded`.
 *
 * The database function `confirm_booking` finds the booking by payment intent
 * and applies every booking and slot change in one transaction. This handler
 * only acts on the outcome it returns:
 *
 * - `confirmed`, `already_confirmed`: send the confirmation email. A
 *   redelivery sends again because the first send may have failed; Resend
 *   dedupes repeats. See `sendBookingConfirmation`.
 * - `cancelled_before_payment`: refund the payment. The booking was never
 *   confirmed, and its slot may since have been booked by someone else. Then,
 *   if the host had accepted the request and it expired unpaid, email both
 *   parties that the payment was refunded.
 * - `cancelled_after_payment`: do nothing. Cancelling a paid booking does not
 *   refund it automatically.
 *
 * Throws on anything else, and on any failure, so the router can return
 * non-2xx and let Stripe retry.
 */
export async function handlePaymentIntentSucceeded(
  event: Stripe.Event,
  supabase: SupabaseClient,
  stripe: Stripe
): Promise<void> {
  const paymentIntentId = (event.data.object as Stripe.PaymentIntent).id;
  const { outcome, bookingId } = await confirmBooking(paymentIntentId, supabase);

  switch (outcome) {
    case 'confirmed':
    case 'already_confirmed':
      await sendBookingConfirmation(bookingId, supabase);
      log('info', outcome === 'confirmed' ? 'webhook.booking_confirmed' : 'webhook.idempotent', {
        paymentIntentId,
        bookingId,
      });
      return;
    case 'cancelled_before_payment':
      await refundLatePayment(paymentIntentId, bookingId, stripe);
      await notifyLatePaymentRefunded(bookingId, supabase);
      return;
    case 'cancelled_after_payment':
      log('info', 'webhook.booking_already_cancelled', { paymentIntentId, bookingId });
      return;
    default:
      throw new Error(`Unrecognised confirm_booking outcome for payment intent ${paymentIntentId}`);
  }
}

async function confirmBooking(
  paymentIntentId: string,
  supabase: SupabaseClient
): Promise<ConfirmBookingResult> {
  const { data, error } = await supabase.rpc('confirm_booking', {
    p_payment_intent_id: paymentIntentId,
  });

  if (error) {
    throw new Error(`confirm_booking failed for payment intent ${paymentIntentId}: ${error.message}`);
  }

  const result = data as { outcome?: unknown; booking_id?: unknown } | null;
  if (result?.outcome === 'not_found') {
    throw new Error(`No booking found for payment intent ${paymentIntentId}`);
  }
  if (typeof result?.outcome !== 'string' || typeof result.booking_id !== 'string') {
    throw new Error(`Malformed confirm_booking result for payment intent ${paymentIntentId}`);
  }

  return { outcome: result.outcome, bookingId: result.booking_id };
}

/**
 * Email both parties that a payment which arrived too late was refunded.
 *
 * Only for a request the host accepted that then expired. A buyer or seller
 * cancellation has its own email, and without `accepted_at`
 * the host never accepted anything.
 */
async function notifyLatePaymentRefunded(
  bookingId: string,
  supabase: SupabaseClient
): Promise<void> {
  const { data, error } = await supabase
    .from('bookings')
    .select('accepted_at, cancel_reason')
    .eq('id', bookingId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to load booking ${bookingId}: ${error.message}`);
  }
  if (!data?.accepted_at || data.cancel_reason !== 'expired') {
    return;
  }

  const parties = await loadBookingParties(bookingId, supabase);
  if (!parties) {
    return;
  }

  const { status: _status, ...emailData } = parties;
  await sendRequestClosedEmail({ ...emailData, reason: 'payment_refunded' });
}
