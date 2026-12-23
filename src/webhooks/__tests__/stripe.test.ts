import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createApp } from '../../app';

const { stripeMock, supabaseMock, emailMock } = vi.hoisted(() => ({
  stripeMock: { getStripe: vi.fn() },
  supabaseMock: { getSupabase: vi.fn() },
  emailMock: { sendBookingConfirmationEmail: vi.fn() },
}));

vi.mock('../../lib/stripe', () => stripeMock);
vi.mock('../../lib/supabase', () => supabaseMock);
vi.mock('../../lib/email', () => emailMock);

const WEBHOOK_SECRET = 'whsec_test_secret_for_signature_verification';
const STRIPE_KEY = 'sk_test_dummy_key_for_local_signature_verification';

const app = createApp();
const stripe = new Stripe(STRIPE_KEY);

const PI_ID = 'pi_test_123';
const BOOKING_ID = 'booking-123';
const SLOT_ID = 'slot-456';
const BUYER_ID = 'buyer-1';
const SELLER_ID = 'seller-2';

interface QueryResult<T> {
  data: T | null;
  error: { message: string } | null;
}

interface FakeSupabase {
  supabase: SupabaseClient;
  rpc: ReturnType<typeof vi.fn>;
  bookingLookup: ReturnType<typeof vi.fn>;
}

const BOOKING_ROW = {
  id: BOOKING_ID,
  slot_id: SLOT_ID,
  buyer_id: BUYER_ID,
  listing_id: 'listing-7',
  amount_cents: 8500,
};

/**
 * Tables expose `select` only: `confirm_booking` owns every write, so a direct
 * update by the handler fails the request.
 */
function createFakeSupabase(options: {
  rpcResult: { data: unknown; error: { message: string } | null };
  bookingResult?: QueryResult<typeof BOOKING_ROW>;
  listingResult?: { data: { title: string; seller_id: string } | null; error: { message: string } | null };
  slotFetchResult?: { data: { start_time: string; end_time: string } | null; error: { message: string } | null };
  buyerProfileResult?: { data: { full_name: string } | null; error: { message: string } | null };
  sellerProfileResult?: { data: { full_name: string } | null; error: { message: string } | null };
  buyerUserResult?: { data: { user: { email: string } | null } | null; error: { message: string } | null };
  sellerUserResult?: { data: { user: { email: string } | null } | null; error: { message: string } | null };
}): FakeSupabase {
  const rpc = vi.fn().mockResolvedValue(options.rpcResult);
  const bookingLookup = vi.fn(() => ({
    single: vi.fn().mockResolvedValue(options.bookingResult ?? { data: BOOKING_ROW, error: null }),
  }));

  const listingResult = options.listingResult ?? {
    data: { title: 'Sunlit Photography Studio', seller_id: SELLER_ID },
    error: null,
  };
  const slotFetchResult = options.slotFetchResult ?? {
    data: { start_time: '2026-08-01T10:00:00.000Z', end_time: '2026-08-01T12:00:00.000Z' },
    error: null,
  };
  const buyerProfileResult = options.buyerProfileResult ?? {
    data: { full_name: 'Buyer User' },
    error: null,
  };
  const sellerProfileResult = options.sellerProfileResult ?? {
    data: { full_name: 'Seller User' },
    error: null,
  };
  const buyerUserResult = options.buyerUserResult ?? {
    data: { user: { email: 'buyer@example.com' } },
    error: null,
  };
  const sellerUserResult = options.sellerUserResult ?? {
    data: { user: { email: 'seller@example.com' } },
    error: null,
  };

  const from = vi.fn((table: string) => {
    if (table === 'bookings') {
      return { select: vi.fn(() => ({ eq: bookingLookup })) };
    }
    if (table === 'availability_slots') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn().mockResolvedValue(slotFetchResult),
          })),
        })),
      };
    }
    if (table === 'listings') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn().mockResolvedValue(listingResult),
          })),
        })),
      };
    }
    if (table === 'profiles') {
      return {
        select: vi.fn(() => ({
          eq: vi.fn((_column: string, id: string) => ({
            single: vi.fn().mockResolvedValue(
              String(id) === BUYER_ID ? buyerProfileResult : sellerProfileResult
            ),
          })),
        })),
      };
    }
    throw new Error(`Unexpected table queried by handler: ${table}`);
  });

  const getUserById = vi.fn((id: string) => {
    if (String(id) === BUYER_ID) {
      return Promise.resolve(buyerUserResult);
    }
    if (String(id) === SELLER_ID) {
      return Promise.resolve(sellerUserResult);
    }
    return Promise.resolve({ data: { user: null }, error: null });
  });

  return {
    supabase: { from, rpc, auth: { admin: { getUserById } } } as unknown as SupabaseClient,
    rpc,
    bookingLookup,
  };
}

function signedEvent(type: string, dataObject: Record<string, unknown>) {
  const payload = JSON.stringify({
    id: 'evt_test_1',
    object: 'event',
    type,
    data: { object: { id: PI_ID, object: 'payment_intent', ...dataObject } },
  });
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  });
  return { payload, signature };
}

function postEvent(payload: string, signature?: string) {
  const req = request(app).post('/webhooks/stripe').set('Content-Type', 'application/json');
  if (signature !== undefined) {
    req.set('stripe-signature', signature);
  }
  return req.send(payload);
}

function refundWithStatus(status: string | null): Stripe.Response<Stripe.Refund> {
  return {
    id: 're_test_1',
    object: 'refund',
    amount: 8500,
    balance_transaction: null,
    charge: 'ch_test_1',
    created: 1785578400,
    currency: 'usd',
    metadata: {},
    payment_intent: PI_ID,
    reason: null,
    receipt_number: null,
    source_transfer_reversal: null,
    status,
    transfer_reversal: null,
    lastResponse: { headers: {}, requestId: 'req_test_1', statusCode: 200 },
  };
}

// Stands in for the real refund call, so no test can reach the Stripe API.
const refundCreate = vi.spyOn(stripe.refunds, 'create');

beforeEach(() => {
  refundCreate.mockReset();
  refundCreate.mockResolvedValue(refundWithStatus('succeeded'));
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  stripeMock.getStripe.mockReset();
  stripeMock.getStripe.mockReturnValue(stripe);
  supabaseMock.getSupabase.mockReset();
  emailMock.sendBookingConfirmationEmail.mockReset();
  emailMock.sendBookingConfirmationEmail.mockResolvedValue(undefined);
});

function useSupabase(options: Parameters<typeof createFakeSupabase>[0]): FakeSupabase {
  const fake = createFakeSupabase(options);
  supabaseMock.getSupabase.mockReturnValue(fake.supabase);
  return fake;
}

function rpcOutcome(outcome: string, bookingId: string | null = BOOKING_ID) {
  return { data: { outcome, booking_id: bookingId }, error: null };
}

function postSucceeded() {
  const { payload, signature } = signedEvent('payment_intent.succeeded', { status: 'succeeded' });
  return postEvent(payload, signature);
}

describe('POST /webhooks/stripe', () => {
  it('rejects a request with an invalid Stripe-Signature header (400)', async () => {
    const { payload } = signedEvent('payment_intent.succeeded', { status: 'succeeded' });
    const res = await postEvent(payload, 't=9999999999,v1=bogus_signature');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    expect(supabaseMock.getSupabase).not.toHaveBeenCalled();
  });

  it('rejects a request with a missing Stripe-Signature header (400)', async () => {
    const { payload } = signedEvent('payment_intent.succeeded', { status: 'succeeded' });
    const res = await postEvent(payload);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    expect(supabaseMock.getSupabase).not.toHaveBeenCalled();
  });

  it('returns 500 when Stripe is not configured', async () => {
    stripeMock.getStripe.mockReturnValue(null);
    const { payload, signature } = signedEvent('payment_intent.succeeded', {
      status: 'succeeded',
    });

    const res = await postEvent(payload, signature);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('returns 500 when the webhook signing secret is missing', async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const { payload, signature } = signedEvent('payment_intent.succeeded', {
      status: 'succeeded',
    });

    const res = await postEvent(payload, signature);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  describe('payment_intent.succeeded', () => {
    it.each(['confirmed', 'already_confirmed'])(
      'emails both parties and refunds nothing when the outcome is %s',
      async (outcome) => {
        const fake = useSupabase({ rpcResult: rpcOutcome(outcome) });

        const res = await postSucceeded();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ received: true, type: 'payment_intent.succeeded' });
        expect(fake.rpc).toHaveBeenCalledTimes(1);
        expect(fake.rpc).toHaveBeenCalledWith('confirm_booking', { p_payment_intent_id: PI_ID });
        expect(fake.bookingLookup).toHaveBeenCalledWith('id', BOOKING_ID);
        // A redelivery sends again because the first send may have failed.
        // Resend dedupes by booking id, as asserted in the lib/email tests.
        expect(emailMock.sendBookingConfirmationEmail).toHaveBeenCalledTimes(1);
        expect(emailMock.sendBookingConfirmationEmail).toHaveBeenCalledWith({
          bookingId: BOOKING_ID,
          buyerEmail: 'buyer@example.com',
          buyerName: 'Buyer User',
          sellerEmail: 'seller@example.com',
          sellerName: 'Seller User',
          listingTitle: 'Sunlit Photography Studio',
          slotStart: '2026-08-01T10:00:00.000Z',
          slotEnd: '2026-08-01T12:00:00.000Z',
          amountCents: 8500,
        });
        expect(refundCreate).not.toHaveBeenCalled();
      }
    );

    it.each(['succeeded', 'pending', 'requires_action'])(
      'refunds a booking cancelled before payment, without an email, when the refund is %s',
      async (status) => {
        useSupabase({ rpcResult: rpcOutcome('cancelled_before_payment') });
        refundCreate.mockResolvedValueOnce(refundWithStatus(status));
        const logged = vi.spyOn(console, 'log');

        const res = await postSucceeded();
        const entries = logged.mock.calls.map(([line]) => JSON.parse(String(line)));
        logged.mockRestore();

        expect(res.status).toBe(200);
        expect(refundCreate).toHaveBeenCalledTimes(1);
        expect(refundCreate).toHaveBeenCalledWith(
          { payment_intent: PI_ID },
          { idempotencyKey: 'refund-cancelled-' + BOOKING_ID }
        );
        expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
        expect(entries).toContainEqual(
          expect.objectContaining({
            event: 'webhook.late_payment_refunded',
            meta: {
              paymentIntentId: PI_ID,
              bookingId: BOOKING_ID,
              refundId: 're_test_1',
              status,
            },
          })
        );
      }
    );

    it.each(['failed', 'canceled', null])(
      'returns 500 and logs an error when the refund comes back %s',
      async (status) => {
        useSupabase({ rpcResult: rpcOutcome('cancelled_before_payment') });
        refundCreate.mockResolvedValueOnce(refundWithStatus(status));
        const logged = vi.spyOn(console, 'log');
        const loggedErrors = vi.spyOn(console, 'error');

        const res = await postSucceeded();
        const lines = logged.mock.calls.map(([line]) => String(line));
        const errors = loggedErrors.mock.calls.map(([line]) => JSON.parse(String(line)));
        logged.mockRestore();
        loggedErrors.mockRestore();

        expect(res.status).toBe(500);
        expect(refundCreate).toHaveBeenCalledTimes(1);
        expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
        expect(errors).toContainEqual(
          expect.objectContaining({
            level: 'error',
            event: 'webhook.late_payment_refund_unsuccessful',
            meta: {
              paymentIntentId: PI_ID,
              bookingId: BOOKING_ID,
              refundId: 're_test_1',
              status,
            },
          })
        );
        expect(lines.some((line) => line.includes('webhook.late_payment_refunded'))).toBe(false);
      }
    );

    it('returns 500 when the refund fails, and the redelivery retries it with the same key', async () => {
      useSupabase({ rpcResult: rpcOutcome('cancelled_before_payment') });
      refundCreate.mockRejectedValueOnce(
        new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'Stripe is down' })
      );

      const first = await postSucceeded();
      const retry = await postSucceeded();

      expect(first.status).toBe(500);
      expect(first.body.error.code).toBe('INTERNAL_ERROR');
      expect(retry.status).toBe(200);
      expect(refundCreate).toHaveBeenCalledTimes(2);
      expect(refundCreate.mock.calls[1]).toEqual(refundCreate.mock.calls[0]);
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });

    it('acks a redelivery whose payment was already refunded', async () => {
      useSupabase({ rpcResult: rpcOutcome('cancelled_before_payment') });
      refundCreate.mockRejectedValueOnce(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'charge_already_refunded',
          message: 'Charge ch_test_1 has already been refunded.',
        })
      );
      const logged = vi.spyOn(console, 'log');

      const res = await postSucceeded();
      const lines = logged.mock.calls.map(([line]) => String(line));
      logged.mockRestore();

      expect(res.status).toBe(200);
      expect(refundCreate).toHaveBeenCalledTimes(1);
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
      expect(lines.some((line) => line.includes('webhook.late_payment_already_refunded'))).toBe(
        true
      );
    });

    it('returns 500 when Stripe rejects the refund with any other error code', async () => {
      useSupabase({ rpcResult: rpcOutcome('cancelled_before_payment') });
      refundCreate.mockRejectedValueOnce(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'charge_disputed',
          message: 'Charge ch_test_1 has been charged back.',
        })
      );

      const res = await postSucceeded();

      expect(res.status).toBe(500);
      expect(refundCreate).toHaveBeenCalledTimes(1);
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });

    it('neither refunds nor emails when the booking was cancelled after payment', async () => {
      useSupabase({ rpcResult: rpcOutcome('cancelled_after_payment') });

      const res = await postSucceeded();

      expect(res.status).toBe(200);
      expect(refundCreate).not.toHaveBeenCalled();
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['no booking has the payment intent', rpcOutcome('not_found', null)],
      ['the database call fails', { data: null, error: { message: 'connection reset' } }],
      ['the outcome is not recognised', rpcOutcome('something_new')],
      ['the result is null', { data: null, error: null }],
      ['the result has no outcome', { data: { booking_id: BOOKING_ID }, error: null }],
      ['a confirmed result has no booking id', rpcOutcome('confirmed', null)],
      ['a refundable result has no booking id', rpcOutcome('cancelled_before_payment', null)],
    ])('returns 500 with no side effects when %s', async (_case, rpcResult) => {
      useSupabase({ rpcResult });

      const res = await postSucceeded();

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(refundCreate).not.toHaveBeenCalled();
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });

    it('returns 500 when the confirmed booking cannot be loaded for its email', async () => {
      const fake = useSupabase({
        rpcResult: rpcOutcome('confirmed'),
        bookingResult: { data: null, error: { message: 'connection reset' } },
      });

      const res = await postSucceeded();

      expect(res.status).toBe(500);
      expect(fake.bookingLookup).toHaveBeenCalledTimes(1);
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });

    it('returns 500 when the confirmation email fails to send', async () => {
      useSupabase({ rpcResult: rpcOutcome('confirmed') });
      emailMock.sendBookingConfirmationEmail.mockRejectedValueOnce(new Error('Resend is down'));

      const res = await postSucceeded();

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(emailMock.sendBookingConfirmationEmail).toHaveBeenCalledTimes(1);
    });

    it('acks the webhook when a missing buyer email makes the email un-sendable', async () => {
      useSupabase({
        rpcResult: rpcOutcome('confirmed'),
        buyerUserResult: { data: { user: null }, error: null },
      });

      const res = await postSucceeded();

      expect(res.status).toBe(200);
      expect(emailMock.sendBookingConfirmationEmail).not.toHaveBeenCalled();
    });
  });

  it('leaves the booking pending on payment_intent.payment_failed', async () => {
    const { payload, signature } = signedEvent('payment_intent.payment_failed', {
      status: 'requires_payment_method',
      last_payment_error: { message: 'Your card was declined.' },
    });

    const res = await postEvent(payload, signature);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, type: 'payment_intent.payment_failed' });
    expect(supabaseMock.getSupabase).not.toHaveBeenCalled();
  });

  it('acknowledges unhandled event types (200, no side effects)', async () => {
    const { payload, signature } = signedEvent('charge.succeeded', {
      id: 'ch_test_1',
      object: 'charge',
    });

    const res = await postEvent(payload, signature);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, type: 'charge.succeeded' });
    expect(supabaseMock.getSupabase).not.toHaveBeenCalled();
  });
});
