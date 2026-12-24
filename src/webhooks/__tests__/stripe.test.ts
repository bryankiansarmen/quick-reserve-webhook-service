import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createApp } from '../../app';

const { stripeMock, supabaseMock, emailMock } = vi.hoisted(() => ({
  stripeMock: { getStripe: vi.fn() },
  supabaseMock: { getSupabase: vi.fn() },
  emailMock: {
    sendBookingConfirmationEmail: vi.fn(),
    sendBookingRequestEmails: vi.fn(),
    sendRequestClosedEmail: vi.fn(),
  },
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
  status: 'confirmed',
  amount_cents: 8500,
  buyer_id: BUYER_ID,
  authorized_at: '2026-07-20T09:00:00.000Z' as string | null,
  accepted_at: null as string | null,
  cancel_reason: null as string | null,
  slot: { start_time: '2026-08-01T10:00:00.000Z', end_time: '2026-08-01T12:00:00.000Z' },
  buyer: { full_name: 'Buyer User' },
  listing: {
    title: 'Sunlit Photography Studio',
    time_zone: 'Asia/Manila',
    seller_id: SELLER_ID,
    seller: { full_name: 'Seller User' },
  },
};

/**
 * Tables expose `select` only: the database functions own every write, so a
 * direct update by a handler fails the request. The only table read is `bookings`,
 * with its slot, profiles and listing embedded.
 */
function createFakeSupabase(options: {
  rpcResult: { data: unknown; error: { message: string } | null };
  bookingResult?: QueryResult<typeof BOOKING_ROW>;
  buyerUserResult?: { data: { user: { email: string } | null } | null; error: { message: string; status?: number } | null };
  sellerUserResult?: { data: { user: { email: string } | null } | null; error: { message: string; status?: number } | null };
}): FakeSupabase {
  const rpc = vi.fn().mockResolvedValue(options.rpcResult);
  const bookingLookup = vi.fn(() => ({
    maybeSingle: vi.fn().mockResolvedValue(options.bookingResult ?? { data: BOOKING_ROW, error: null }),
  }));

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

// Stand in for the real Stripe calls, so no test can reach the Stripe API.
const refundCreate = vi.spyOn(stripe.refunds, 'create');
const chargeRetrieve = vi.spyOn(stripe.charges, 'retrieve');
const intentCancel = vi.spyOn(stripe.paymentIntents, 'cancel');
const intentRetrieve = vi.spyOn(stripe.paymentIntents, 'retrieve');

type StripeCharge = Stripe.Response<Stripe.Charge>;
type StripeIntent = Stripe.Response<Stripe.PaymentIntent>;

const CHARGE_ID = 'ch_test_1';
const CAPTURE_BEFORE = 1785578400;
const RESPOND_BY = '2026-08-01T08:00:00.000Z';

function chargeWithCard(card: Record<string, unknown>) {
  return { id: CHARGE_ID, payment_method_details: { card } } as unknown as StripeCharge;
}

function intentWithStatus(status: string) {
  return { id: PI_ID, status } as unknown as StripeIntent;
}

beforeEach(() => {
  refundCreate.mockReset();
  refundCreate.mockResolvedValue(refundWithStatus('succeeded'));
  chargeRetrieve.mockReset();
  chargeRetrieve.mockResolvedValue(chargeWithCard({ capture_before: CAPTURE_BEFORE }));
  intentCancel.mockReset();
  intentCancel.mockResolvedValue(intentWithStatus('canceled'));
  intentRetrieve.mockReset();
  intentRetrieve.mockRejectedValue(new Error('Unexpected paymentIntents.retrieve call'));
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  stripeMock.getStripe.mockReset();
  stripeMock.getStripe.mockReturnValue(stripe);
  supabaseMock.getSupabase.mockReset();
  emailMock.sendBookingConfirmationEmail.mockReset();
  emailMock.sendBookingConfirmationEmail.mockResolvedValue(undefined);
  emailMock.sendBookingRequestEmails.mockReset();
  emailMock.sendBookingRequestEmails.mockResolvedValue(true);
  emailMock.sendRequestClosedEmail.mockReset();
  emailMock.sendRequestClosedEmail.mockResolvedValue(true);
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
          timeZone: 'Asia/Manila',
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

    it('returns 500 when the auth service fails, and the redelivery sends the email', async () => {
      const fake = useSupabase({
        rpcResult: rpcOutcome('confirmed'),
        sellerUserResult: { data: { user: null }, error: { message: 'upstream unavailable', status: 500 } },
      });
      const failed = await postSucceeded();

      const healthy = useSupabase({ rpcResult: rpcOutcome('already_confirmed') });
      const retry = await postSucceeded();

      expect(fake.rpc).toHaveBeenCalledTimes(1);
      expect(healthy.rpc).toHaveBeenCalledTimes(1);
      expect(failed.status).toBe(500);
      expect(retry.status).toBe(200);
      expect(emailMock.sendBookingConfirmationEmail).toHaveBeenCalledTimes(1);
    });

    it('returns 500 when the confirmation email fails to send', async () => {
      useSupabase({ rpcResult: rpcOutcome('confirmed') });
      emailMock.sendBookingConfirmationEmail.mockRejectedValueOnce(new Error('Resend is down'));

      const res = await postSucceeded();

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(emailMock.sendBookingConfirmationEmail).toHaveBeenCalledTimes(1);
    });

    it('acks the webhook when the confirmation email cannot be delivered', async () => {
      useSupabase({ rpcResult: rpcOutcome('confirmed') });
      emailMock.sendBookingConfirmationEmail.mockResolvedValueOnce(false);

      const res = await postSucceeded();

      expect(res.status).toBe(200);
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

    describe('when a late payment is refunded', () => {
      const ACCEPTED_AT = '2026-07-21T09:00:00.000Z';

      function useCancelledBooking(accepted_at: string | null, cancel_reason: string | null) {
        useSupabase({
          rpcResult: rpcOutcome('cancelled_before_payment'),
          bookingResult: {
            data: { ...BOOKING_ROW, status: 'cancelled', accepted_at, cancel_reason },
            error: null,
          },
        });
      }

      it('emails both parties of an accepted request, after the refund', async () => {
        useCancelledBooking(ACCEPTED_AT, 'expired');

        const res = await postSucceeded();

        expect(res.status).toBe(200);
        expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledTimes(1);
        expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledWith({
          bookingId: BOOKING_ID,
          buyerEmail: 'buyer@example.com',
          buyerName: 'Buyer User',
          sellerEmail: 'seller@example.com',
          sellerName: 'Seller User',
          listingTitle: 'Sunlit Photography Studio',
          timeZone: 'Asia/Manila',
          slotStart: '2026-08-01T10:00:00.000Z',
          slotEnd: '2026-08-01T12:00:00.000Z',
          amountCents: 8500,
          reason: 'payment_refunded',
        });
        expect(refundCreate.mock.invocationCallOrder[0]).toBeLessThan(
          emailMock.sendRequestClosedEmail.mock.invocationCallOrder[0]
        );
      });

      it.each([
        ['the buyer cancelled', ACCEPTED_AT, 'buyer_cancelled'],
        ['the seller cancelled', ACCEPTED_AT, 'seller_cancelled'],
        ['the host never accepted, as with an instant booking', null, 'expired'],
        ['no reason was recorded', ACCEPTED_AT, null],
      ])('refunds without an email when %s', async (_case, acceptedAt, reason) => {
        useCancelledBooking(acceptedAt, reason);

        const res = await postSucceeded();

        expect(res.status).toBe(200);
        expect(refundCreate).toHaveBeenCalledTimes(1);
        expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
      });

      it('sends no email when the refund did not go through', async () => {
        useCancelledBooking(ACCEPTED_AT, 'expired');
        refundCreate.mockResolvedValueOnce(refundWithStatus('failed'));

        expect((await postSucceeded()).status).toBe(500);
        expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
      });

      it('sends the email on the redelivery when the first send failed', async () => {
        useCancelledBooking(ACCEPTED_AT, 'expired');
        emailMock.sendRequestClosedEmail.mockRejectedValueOnce(new Error('Resend is down'));

        expect((await postSucceeded()).status).toBe(500);
        refundCreate.mockRejectedValueOnce(
          new Stripe.errors.StripeInvalidRequestError({
            type: 'invalid_request_error',
            code: 'charge_already_refunded',
            message: 'Charge ch_test_1 has already been refunded.',
          })
        );
        expect((await postSucceeded()).status).toBe(200);

        expect(refundCreate.mock.calls[1]).toEqual(refundCreate.mock.calls[0]);
        const [first, second] = emailMock.sendRequestClosedEmail.mock.calls;
        expect(second).toEqual(first);
      });

      it('returns 500 when the booking cannot be read after the refund', async () => {
        useSupabase({
          rpcResult: rpcOutcome('cancelled_before_payment'),
          bookingResult: { data: null, error: { message: 'connection reset' } },
        });

        expect((await postSucceeded()).status).toBe(500);
        expect(refundCreate).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('payment_intent.amount_capturable_updated', () => {
    const TYPE = 'payment_intent.amount_capturable_updated';

    function postAuthorized(intent: Record<string, unknown> = {}) {
      const { payload, signature } = signedEvent(TYPE, {
        status: 'requires_capture',
        latest_charge: CHARGE_ID,
        ...intent,
      });
      return postEvent(payload, signature);
    }

    function authorizeOutcome(outcome: string, respondBy: string | null = RESPOND_BY) {
      return {
        data: { outcome, booking_id: BOOKING_ID, respond_by: respondBy },
        error: null,
      };
    }

    function unexpectedState() {
      return new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'payment_intent_unexpected_state',
        message: 'You cannot cancel this PaymentIntent.',
      });
    }

    it.each(['authorized', 'already_authorized'])(
      'records the hold and sends the request emails when the outcome is %s',
      async (outcome) => {
        const fake = useSupabase({ rpcResult: authorizeOutcome(outcome) });

        const res = await postAuthorized();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ received: true, type: TYPE });
        expect(chargeRetrieve).toHaveBeenCalledWith(CHARGE_ID);
        expect(fake.rpc).toHaveBeenCalledTimes(1);
        expect(fake.rpc).toHaveBeenCalledWith('authorize_booking', {
          p_payment_intent_id: PI_ID,
          p_capture_before: new Date(CAPTURE_BEFORE * 1000).toISOString(),
        });
        expect(emailMock.sendBookingRequestEmails).toHaveBeenCalledTimes(1);
        expect(emailMock.sendBookingRequestEmails).toHaveBeenCalledWith({
          bookingId: BOOKING_ID,
          buyerEmail: 'buyer@example.com',
          buyerName: 'Buyer User',
          sellerEmail: 'seller@example.com',
          sellerName: 'Seller User',
          listingTitle: 'Sunlit Photography Studio',
          timeZone: 'Asia/Manila',
          slotStart: '2026-08-01T10:00:00.000Z',
          slotEnd: '2026-08-01T12:00:00.000Z',
          amountCents: 8500,
          respondBy: RESPOND_BY,
        });
        expect(intentCancel).not.toHaveBeenCalled();
      }
    );

    it('passes null when the charge does not say when the hold expires', async () => {
      chargeRetrieve.mockResolvedValueOnce(chargeWithCard({}));
      const fake = useSupabase({ rpcResult: authorizeOutcome('authorized') });

      const res = await postAuthorized();

      expect(res.status).toBe(200);
      expect(fake.rpc).toHaveBeenCalledWith('authorize_booking', {
        p_payment_intent_id: PI_ID,
        p_capture_before: null,
      });
    });

    it('passes null when the intent has no charge', async () => {
      const fake = useSupabase({ rpcResult: authorizeOutcome('authorized') });

      const res = await postAuthorized({ latest_charge: null });

      expect(res.status).toBe(200);
      expect(chargeRetrieve).not.toHaveBeenCalled();
      expect(fake.rpc).toHaveBeenCalledWith('authorize_booking', {
        p_payment_intent_id: PI_ID,
        p_capture_before: null,
      });
    });

    it('returns 500 without recording the hold when the charge cannot be fetched', async () => {
      chargeRetrieve.mockRejectedValueOnce(new Error('Stripe is down'));
      const fake = useSupabase({ rpcResult: authorizeOutcome('authorized') });

      const res = await postAuthorized();

      expect(res.status).toBe(500);
      expect(fake.rpc).not.toHaveBeenCalled();
    });

    it('releases the hold and sends no request emails when the booking is cancelled', async () => {
      useSupabase({ rpcResult: authorizeOutcome('cancelled') });

      const res = await postAuthorized();

      expect(res.status).toBe(200);
      expect(intentCancel).toHaveBeenCalledTimes(1);
      expect(intentCancel).toHaveBeenCalledWith(PI_ID);
      expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
    });

    it.each(['canceled', 'succeeded'])(
      'acks when the intent of a cancelled booking is already %s',
      async (status) => {
        useSupabase({ rpcResult: authorizeOutcome('cancelled') });
        intentCancel.mockRejectedValueOnce(unexpectedState());
        intentRetrieve.mockResolvedValueOnce(intentWithStatus(status));

        const res = await postAuthorized();

        expect(res.status).toBe(200);
        expect(intentRetrieve).toHaveBeenCalledWith(PI_ID);
        // A succeeded intent is refunded by the payment_intent.succeeded handler.
        expect(refundCreate).not.toHaveBeenCalled();
        expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
      }
    );

    it('returns 500 when the intent is in a state that still holds the card', async () => {
      useSupabase({ rpcResult: authorizeOutcome('cancelled') });
      intentCancel.mockRejectedValueOnce(unexpectedState());
      intentRetrieve.mockResolvedValueOnce(intentWithStatus('processing'));

      const res = await postAuthorized();

      expect(res.status).toBe(500);
    });

    it('returns 500 when the cancel call fails, and the redelivery cancels again', async () => {
      useSupabase({ rpcResult: authorizeOutcome('cancelled') });
      intentCancel.mockRejectedValueOnce(
        new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'Stripe is down' })
      );

      const first = await postAuthorized();
      const retry = await postAuthorized();

      expect(first.status).toBe(500);
      expect(retry.status).toBe(200);
      expect(intentCancel).toHaveBeenCalledTimes(2);
      expect(intentRetrieve).not.toHaveBeenCalled();
    });

    it('does nothing when the booking is already confirmed', async () => {
      useSupabase({ rpcResult: authorizeOutcome('already_confirmed') });

      const res = await postAuthorized();

      expect(res.status).toBe(200);
      expect(intentCancel).not.toHaveBeenCalled();
      expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
    });

    it.each([
      ['no booking has the payment intent', rpcOutcome('not_found', null)],
      ['the database call fails', { data: null, error: { message: 'connection reset' } }],
      ['the outcome is not recognised', authorizeOutcome('something_new')],
      ['the result is null', { data: null, error: null }],
      ['the result has no booking id', rpcOutcome('authorized', null)],
      ['an authorized result has no deadline', authorizeOutcome('authorized', null)],
    ])('returns 500 with no side effects when %s', async (_case, rpcResult) => {
      useSupabase({ rpcResult });

      const res = await postAuthorized();

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(intentCancel).not.toHaveBeenCalled();
      expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
    });

    it('returns 500 when the request emails fail to send', async () => {
      useSupabase({ rpcResult: authorizeOutcome('authorized') });
      emailMock.sendBookingRequestEmails.mockRejectedValueOnce(new Error('Resend is down'));

      const res = await postAuthorized();

      expect(res.status).toBe(500);
    });

    it('acks when a missing address makes the emails un-sendable', async () => {
      useSupabase({
        rpcResult: authorizeOutcome('authorized'),
        buyerUserResult: { data: { user: null }, error: null },
      });

      const res = await postAuthorized();

      expect(res.status).toBe(200);
      expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
    });

    it.each(['succeeded', 'canceled', 'processing'])(
      'does nothing when the intent status is %s',
      async (status) => {
        const fake = useSupabase({ rpcResult: authorizeOutcome('authorized') });

        const res = await postAuthorized({ status });

        expect(res.status).toBe(200);
        expect(chargeRetrieve).not.toHaveBeenCalled();
        expect(fake.rpc).not.toHaveBeenCalled();
        expect(emailMock.sendBookingRequestEmails).not.toHaveBeenCalled();
      }
    );
  });

  describe('payment_intent.canceled', () => {
    const TYPE = 'payment_intent.canceled';

    function postCanceled() {
      const { payload, signature } = signedEvent(TYPE, {
        status: 'canceled',
        latest_charge: CHARGE_ID,
      });
      return postEvent(payload, signature);
    }

    function releaseOutcome(
      cancelReason: string | null,
      captureMethod = 'manual',
      outcome = 'released'
    ) {
      return {
        data: {
          outcome,
          booking_id: BOOKING_ID,
          capture_method: captureMethod,
          cancel_reason: cancelReason,
        },
        error: null,
      };
    }

    it.each(['declined', 'expired'])(
      'tells the buyer their request was closed when it was %s',
      async (reason) => {
        const fake = useSupabase({ rpcResult: releaseOutcome(reason) });

        const res = await postCanceled();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ received: true, type: TYPE });
        expect(fake.rpc).toHaveBeenCalledTimes(1);
        expect(fake.rpc).toHaveBeenCalledWith('release_booking', { p_payment_intent_id: PI_ID });
        expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledTimes(1);
        expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledWith({
          bookingId: BOOKING_ID,
          buyerEmail: 'buyer@example.com',
          buyerName: 'Buyer User',
          sellerEmail: 'seller@example.com',
          sellerName: 'Seller User',
          listingTitle: 'Sunlit Photography Studio',
          timeZone: 'Asia/Manila',
          slotStart: '2026-08-01T10:00:00.000Z',
          slotEnd: '2026-08-01T12:00:00.000Z',
          amountCents: 8500,
          reason,
        });
      }
    );

    it.each([
      ['expired', 'payment_failed'],
      ['declined', 'declined'],
    ])('closes an accepted request that was %s with reason %s', async (cancelReason, reason) => {
      useSupabase({
        rpcResult: releaseOutcome(cancelReason),
        bookingResult: {
          data: { ...BOOKING_ROW, accepted_at: '2026-07-21T09:00:00.000Z' },
          error: null,
        },
      });

      const res = await postCanceled();

      expect(res.status).toBe(200);
      expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledTimes(1);
      expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: BOOKING_ID, reason })
      );
    });

    // The event carries a charge here, as it does after a declined card, so the
    // charge alone must not count as a hold.
    it('sends nothing when the checkout expired before a hold was recorded', async () => {
      useSupabase({
        rpcResult: releaseOutcome('expired'),
        bookingResult: { data: { ...BOOKING_ROW, authorized_at: null }, error: null },
      });

      const res = await postCanceled();

      expect(res.status).toBe(200);
      expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['the booking was charged at checkout', releaseOutcome('expired', 'automatic')],
      ['the buyer cancelled', releaseOutcome('buyer_cancelled')],
      ['the seller cancelled', releaseOutcome('seller_cancelled')],
      ['no reason was recorded', releaseOutcome(null)],
      ['the booking is confirmed', releaseOutcome(null, 'manual', 'already_confirmed')],
      ['no booking has the payment intent', rpcOutcome('not_found', null)],
    ])('acks without an email when %s', async (_case, rpcResult) => {
      useSupabase({ rpcResult });

      const res = await postCanceled();

      expect(res.status).toBe(200);
      expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['the database call fails', { data: null, error: { message: 'connection reset' } }],
      ['the outcome is not recognised', releaseOutcome('expired', 'manual', 'something_new')],
      ['the result is null', { data: null, error: null }],
      ['a released result has no booking id', rpcOutcome('released', null)],
    ])('returns 500 without an email when %s', async (_case, rpcResult) => {
      useSupabase({ rpcResult });

      const res = await postCanceled();

      expect(res.status).toBe(500);
      expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
    });

    it('returns 500 when the booking cannot be read', async () => {
      useSupabase({
        rpcResult: releaseOutcome('expired'),
        bookingResult: { data: null, error: { message: 'connection reset' } },
      });

      const res = await postCanceled();

      expect(res.status).toBe(500);
      expect(emailMock.sendRequestClosedEmail).not.toHaveBeenCalled();
    });

    it('sends again on redelivery after a failed send, leaving duplicates to the idempotency keys', async () => {
      useSupabase({
        rpcResult: releaseOutcome('expired'),
        bookingResult: {
          data: { ...BOOKING_ROW, accepted_at: '2026-07-21T09:00:00.000Z' },
          error: null,
        },
      });
      emailMock.sendRequestClosedEmail.mockRejectedValueOnce(new Error('Resend is down'));

      expect((await postCanceled()).status).toBe(500);
      expect((await postCanceled()).status).toBe(200);

      expect(emailMock.sendRequestClosedEmail).toHaveBeenCalledTimes(2);
      const [first, second] = emailMock.sendRequestClosedEmail.mock.calls;
      expect(second).toEqual(first);
      expect(second[0]).toMatchObject({ bookingId: BOOKING_ID, reason: 'payment_failed' });
    });

    it('returns 500 when the closed email fails to send', async () => {
      useSupabase({ rpcResult: releaseOutcome('declined') });
      emailMock.sendRequestClosedEmail.mockRejectedValueOnce(new Error('Resend is down'));

      const res = await postCanceled();

      expect(res.status).toBe(500);
    });
  });

  it.each([
    'payment_intent.succeeded',
    'payment_intent.amount_capturable_updated',
    'payment_intent.canceled',
  ])('returns 500 for %s when the database is not configured', async (type) => {
    supabaseMock.getSupabase.mockReturnValue(null);
    const { payload, signature } = signedEvent(type, { status: 'requires_capture' });

    const res = await postEvent(payload, signature);

    expect(res.status).toBe(500);
    expect(res.body.error.message).toBe('Database is not configured');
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
