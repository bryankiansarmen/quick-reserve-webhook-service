import Stripe from 'stripe';

import { log } from './log';

/**
 * Cancel a payment intent so its hold leaves the buyer's card.
 *
 * Returns `canceled` when nothing is held any more, including when the intent
 * was already cancelled, and `succeeded` when the card had already been
 * charged, which is left to the caller. Stripe refuses to cancel in both of
 * those cases, so a refusal is settled by looking up the intent's status.
 * Throws in every other case.
 */
export async function releaseHold(
  paymentIntentId: string,
  bookingId: string,
  stripe: Stripe
): Promise<'canceled' | 'succeeded'> {
  try {
    await stripe.paymentIntents.cancel(paymentIntentId);
  } catch (err) {
    if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) {
      throw err;
    }
    const { status } = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (status !== 'canceled' && status !== 'succeeded') {
      throw err;
    }
    log('info', 'hold.already_settled', { paymentIntentId, bookingId, status });
    return status === 'succeeded' ? 'succeeded' : 'canceled';
  }
  log('info', 'hold.released', { paymentIntentId, bookingId });
  return 'canceled';
}
