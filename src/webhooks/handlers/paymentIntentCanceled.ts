import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import { loadBookingParties } from '../../lib/bookingParties';
import { sendRequestClosedEmail } from '../../lib/email';
import { log } from '../../lib/log';

interface ReleaseBookingResult {
  outcome: string;
  bookingId: string | null;
  captureMethod: unknown;
  cancelReason: unknown;
}

/**
 * Handle `payment_intent.canceled`: nothing is held or charged any more.
 *
 * The database function `release_booking` records it, and cancels the booking
 * if it was still pending. Emails go out only when the request was declined or
 * expired, not when a person cancelled the booking: to the buyer, and also to
 * the host when they had accepted a request that then went unpaid.
 *
 * `not_found` is acknowledged: the web app cancels the intent when it could
 * not create the booking. Throws on any failure so that Stripe retries.
 */
export async function handlePaymentIntentCanceled(
  event: Stripe.Event,
  supabase: SupabaseClient
): Promise<void> {
  const paymentIntentId = (event.data.object as Stripe.PaymentIntent).id;
  const { outcome, bookingId, captureMethod, cancelReason } = await releaseBooking(
    paymentIntentId,
    supabase
  );

  switch (outcome) {
    case 'released':
      if (!bookingId) {
        throw new Error(`Malformed release_booking result for payment intent ${paymentIntentId}`);
      }
      if (captureMethod === 'manual' && (cancelReason === 'declined' || cancelReason === 'expired')) {
        await notifyRequestClosed(bookingId, cancelReason, supabase);
      }
      log('info', 'webhook.payment_intent_released', { paymentIntentId, bookingId, cancelReason });
      return;
    case 'already_confirmed':
      log('warn', 'webhook.canceled_intent_of_confirmed_booking', { paymentIntentId, bookingId });
      return;
    case 'not_found':
      log('info', 'webhook.canceled_intent_without_booking', { paymentIntentId });
      return;
    default:
      throw new Error(`Unrecognised release_booking outcome for payment intent ${paymentIntentId}`);
  }
}

async function releaseBooking(
  paymentIntentId: string,
  supabase: SupabaseClient
): Promise<ReleaseBookingResult> {
  const { data, error } = await supabase.rpc('release_booking', {
    p_payment_intent_id: paymentIntentId,
  });

  if (error) {
    throw new Error(
      `release_booking failed for payment intent ${paymentIntentId}: ${error.message}`
    );
  }

  const result = data as Record<string, unknown> | null;
  if (typeof result?.outcome !== 'string') {
    throw new Error(`Malformed release_booking result for payment intent ${paymentIntentId}`);
  }

  return {
    outcome: result.outcome,
    bookingId: typeof result.booking_id === 'string' ? result.booking_id : null,
    captureMethod: result.capture_method,
    cancelReason: result.cancel_reason,
  };
}

/**
 * Email that a request is closed, if there was one: the buyer, and the host too
 * when it failed on the payment.
 *
 * A checkout abandoned before the card was held also ends as `expired`, but
 * the host never saw a request. The intent cannot tell the two apart, because
 * its `latest_charge` is also set after a declined card; `authorized_at` can.
 * A request that expired after the host accepted it failed on the payment.
 */
async function notifyRequestClosed(
  bookingId: string,
  cancelReason: 'declined' | 'expired',
  supabase: SupabaseClient
): Promise<void> {
  const { data, error } = await supabase
    .from('bookings')
    .select('authorized_at, accepted_at')
    .eq('id', bookingId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to load booking ${bookingId}: ${error.message}`);
  }
  if (!data?.authorized_at) {
    return;
  }

  const parties = await loadBookingParties(bookingId, supabase);
  if (!parties) {
    return;
  }

  const { status: _status, ...emailData } = parties;
  const reason = cancelReason === 'expired' && data.accepted_at ? 'payment_failed' : cancelReason;
  await sendRequestClosedEmail({ ...emailData, reason });
}
