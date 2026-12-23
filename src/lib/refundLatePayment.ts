import Stripe from 'stripe';

import { log } from './log';

/** Refund statuses that mean the money is returned or on its way. */
const ACCEPTED_REFUND_STATUSES = ['succeeded', 'pending', 'requires_action'];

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
export async function refundLatePayment(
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
