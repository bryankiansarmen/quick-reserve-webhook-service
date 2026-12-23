import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';

import { releaseHold } from '../releaseHold';

const cancel = vi.fn();
const retrieve = vi.fn();
const stripe = { paymentIntents: { cancel, retrieve } } as unknown as Stripe;

const invalidRequest = (code?: string) =>
  new Stripe.errors.StripeInvalidRequestError({
    type: 'invalid_request_error',
    code,
    message: 'You cannot cancel this PaymentIntent.',
  });

beforeEach(() => {
  cancel.mockReset();
  retrieve.mockReset();
});

describe('releaseHold', () => {
  it('cancels the intent', async () => {
    cancel.mockResolvedValue({ status: 'canceled' });

    await expect(releaseHold('pi_1', 'booking-1', stripe)).resolves.toBe('canceled');
    expect(cancel).toHaveBeenCalledWith('pi_1');
    expect(retrieve).not.toHaveBeenCalled();
  });

  it.each([
    ['canceled', 'payment_intent_unexpected_state'],
    ['succeeded', 'payment_intent_unexpected_state'],
    ['canceled', 'some_other_code'],
    ['succeeded', undefined],
  ])('returns %s when Stripe refuses with code %s for that status', async (status, code) => {
    cancel.mockRejectedValue(invalidRequest(code));
    retrieve.mockResolvedValue({ status });

    await expect(releaseHold('pi_1', 'booking-1', stripe)).resolves.toBe(status);
    expect(retrieve).toHaveBeenCalledWith('pi_1');
  });

  it('rethrows the refusal when the intent is in any other status', async () => {
    const refusal = invalidRequest('payment_intent_unexpected_state');
    cancel.mockRejectedValue(refusal);
    retrieve.mockResolvedValue({ status: 'requires_capture' });

    await expect(releaseHold('pi_1', 'booking-1', stripe)).rejects.toBe(refusal);
  });

  it('rethrows any other error without looking the intent up', async () => {
    const outage = new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'Down' });
    cancel.mockRejectedValue(outage);

    await expect(releaseHold('pi_1', 'booking-1', stripe)).rejects.toBe(outage);
    expect(retrieve).not.toHaveBeenCalled();
  });
});
