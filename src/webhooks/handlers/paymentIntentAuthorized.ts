import type { SupabaseClient } from '@supabase/supabase-js';
import Stripe from 'stripe';

import { loadBookingParties } from '../../lib/bookingParties';
import { sendBookingRequestEmails } from '../../lib/email';
import { log } from '../../lib/log';

interface AuthorizeBookingResult {
  outcome: string;
  bookingId: string;
  respondBy: string | null;
}

/**
 * Handle `payment_intent.amount_capturable_updated`: the buyer's card now has
 * a hold for a request-to-book booking.
 *
 * The database function `authorize_booking` records the hold and the host's
 * deadline. This handler only acts on the outcome it returns:
 *
 * - `authorized`, `already_authorized`: send the request emails. A redelivery
 *   sends again because the first send may have failed; Resend dedupes repeats.
 * - `cancelled`: the booking can no longer go ahead, so release the hold.
 * - `already_confirmed`: do nothing.
 *
 * Throws on anything else, and on any failure, so the router can return
 * non-2xx and let Stripe retry.
 */
export async function handlePaymentIntentAuthorized(
  event: Stripe.Event,
  supabase: SupabaseClient,
  stripe: Stripe
): Promise<void> {
  const paymentIntent = event.data.object as Stripe.PaymentIntent;
  const paymentIntentId = paymentIntent.id;

  if (paymentIntent.status !== 'requires_capture') {
    log('info', 'webhook.no_hold_to_record', { paymentIntentId, status: paymentIntent.status });
    return;
  }

  const captureBefore = await loadCaptureBefore(paymentIntent, stripe);
  const { outcome, bookingId, respondBy } = await authorizeBooking(
    paymentIntentId,
    captureBefore,
    supabase
  );

  switch (outcome) {
    case 'authorized':
    case 'already_authorized':
      if (!respondBy) {
        throw new Error(`authorize_booking gave no deadline for payment intent ${paymentIntentId}`);
      }
      await sendRequestEmails(bookingId, respondBy, supabase);
      log('info', outcome === 'authorized' ? 'webhook.hold_recorded' : 'webhook.idempotent', {
        paymentIntentId,
        bookingId,
      });
      return;
    case 'cancelled':
      await releaseHold(paymentIntentId, bookingId, stripe);
      return;
    case 'already_confirmed':
      log('info', 'webhook.booking_already_confirmed', { paymentIntentId, bookingId });
      return;
    default:
      throw new Error(
        `Unrecognised authorize_booking outcome for payment intent ${paymentIntentId}`
      );
  }
}

/** When the hold expires, as an ISO timestamp, or null if Stripe does not say. */
async function loadCaptureBefore(
  paymentIntent: Stripe.PaymentIntent,
  stripe: Stripe
): Promise<string | null> {
  const latestCharge = paymentIntent.latest_charge;
  if (!latestCharge) {
    return null;
  }

  const chargeId = typeof latestCharge === 'string' ? latestCharge : latestCharge.id;
  const charge = await stripe.charges.retrieve(chargeId);
  const captureBefore = charge.payment_method_details?.card?.capture_before;
  return captureBefore ? new Date(captureBefore * 1000).toISOString() : null;
}

async function authorizeBooking(
  paymentIntentId: string,
  captureBefore: string | null,
  supabase: SupabaseClient
): Promise<AuthorizeBookingResult> {
  const { data, error } = await supabase.rpc('authorize_booking', {
    p_payment_intent_id: paymentIntentId,
    p_capture_before: captureBefore,
  });

  if (error) {
    throw new Error(
      `authorize_booking failed for payment intent ${paymentIntentId}: ${error.message}`
    );
  }

  const result = data as { outcome?: unknown; booking_id?: unknown; respond_by?: unknown } | null;
  if (result?.outcome === 'not_found') {
    throw new Error(`No booking found for payment intent ${paymentIntentId}`);
  }
  if (typeof result?.outcome !== 'string' || typeof result.booking_id !== 'string') {
    throw new Error(`Malformed authorize_booking result for payment intent ${paymentIntentId}`);
  }

  return {
    outcome: result.outcome,
    bookingId: result.booking_id,
    respondBy: typeof result.respond_by === 'string' ? result.respond_by : null,
  };
}

async function sendRequestEmails(
  bookingId: string,
  respondBy: string,
  supabase: SupabaseClient
): Promise<void> {
  const parties = await loadBookingParties(bookingId, supabase);
  if (!parties) {
    return;
  }

  const { status: _status, ...emailData } = parties;
  await sendBookingRequestEmails({ ...emailData, respondBy });
}

/**
 * Cancel the payment intent so the hold leaves the buyer's card.
 *
 * Stripe refuses to cancel an intent that is already cancelled, which is the
 * state we want, or that has succeeded, which the `payment_intent.succeeded`
 * handler refunds. Any other refusal throws.
 */
async function releaseHold(
  paymentIntentId: string,
  bookingId: string,
  stripe: Stripe
): Promise<void> {
  try {
    await stripe.paymentIntents.cancel(paymentIntentId);
  } catch (err) {
    if (
      !(err instanceof Stripe.errors.StripeError) ||
      err.code !== 'payment_intent_unexpected_state'
    ) {
      throw err;
    }
    const { status } = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (status !== 'canceled' && status !== 'succeeded') {
      throw err;
    }
    log('info', 'webhook.hold_already_settled', { paymentIntentId, bookingId, status });
    return;
  }
  log('info', 'webhook.hold_released', { paymentIntentId, bookingId });
}
