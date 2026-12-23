import type { SupabaseClient } from '@supabase/supabase-js';
import Stripe from 'stripe';

import { log } from '../../lib/log';
import { sendBookingConfirmation, type ConfirmedBooking } from './bookingConfirmed';

/** Refund statuses that mean the money is returned or on its way. */
const ACCEPTED_REFUND_STATUSES = ['succeeded', 'pending', 'requires_action'];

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
 *   confirmed, and its slot may since have been booked by someone else.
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
      await sendBookingConfirmation(await loadBooking(bookingId, supabase), supabase);
      log('info', outcome === 'confirmed' ? 'webhook.booking_confirmed' : 'webhook.idempotent', {
        paymentIntentId,
        bookingId,
      });
      return;
    case 'cancelled_before_payment':
      await refundLatePayment(paymentIntentId, bookingId, stripe);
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

async function loadBooking(bookingId: string, supabase: SupabaseClient): Promise<ConfirmedBooking> {
  const { data, error } = await supabase
    .from('bookings')
    .select('id, slot_id, buyer_id, listing_id, amount_cents')
    .eq('id', bookingId)
    .single();

  if (error || !data) {
    throw new Error(`Failed to load booking ${bookingId}: ${error?.message ?? 'no row returned'}`);
  }

  return data as ConfirmedBooking;
}

/**
 * Refund a payment that arrived after its booking was cancelled.
 *
 * `confirm_booking` returns the same outcome on every redelivery. The
 * idempotency key covers retries until Stripe expires it; after that, Stripe
 * rejects the repeat as already refunded, which is the state we want.
 *
 * Stripe can also return a refund that did not go through (`failed` or
 * `canceled`), so any status that is not accepted throws.
 */
async function refundLatePayment(
  paymentIntentId: string,
  bookingId: string,
  stripe: Stripe
): Promise<void> {
  let refund: Stripe.Refund;
  try {
    refund = await stripe.refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: `refund-cancelled-${bookingId}` }
    );
  } catch (err) {
    if (err instanceof Stripe.errors.StripeError && err.code === 'charge_already_refunded') {
      log('info', 'webhook.late_payment_already_refunded', { paymentIntentId, bookingId });
      return;
    }
    throw err;
  }

  const meta = { paymentIntentId, bookingId, refundId: refund.id, status: refund.status };
  if (!refund.status || !ACCEPTED_REFUND_STATUSES.includes(refund.status)) {
    log('error', 'webhook.late_payment_refund_unsuccessful', meta);
    throw new Error(`Refund ${refund.id} for booking ${bookingId} has status ${refund.status}`);
  }
  log('info', 'webhook.late_payment_refunded', meta);
}
