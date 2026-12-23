import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import Stripe from 'stripe';

import { releaseHolds, startReleaseHolds } from '../releaseHolds';
import { releaseHold } from '../../lib/releaseHold';
import { refundLatePayment } from '../../lib/refundLatePayment';

vi.mock('../../lib/releaseHold', () => ({ releaseHold: vi.fn() }));
vi.mock('../../lib/refundLatePayment', () => ({ refundLatePayment: vi.fn() }));

const stripe = {} as Stripe;

interface Harness {
  supabase: SupabaseClient;
  select: ReturnType<typeof vi.fn>;
  selectCalls: Array<[string, ...unknown[]]>;
  updateCalls: Array<{ values: unknown; filters: Array<[string, ...unknown[]]> }>;
}

/** Records every filter so tests can assert the query, not just its result. */
function makeSupabase(opts: {
  rows?: Array<{ id: string; stripe_payment_intent_id: string }>;
  selectError?: unknown;
  markErrors?: Record<string, unknown>;
  touchErrors?: Record<string, unknown>;
}): Harness {
  const selectCalls: Harness['selectCalls'] = [];
  const updateCalls: Harness['updateCalls'] = [];
  const select = vi.fn();

  const from = vi.fn(() => ({
    select: (columns: string) => {
      select(columns);
      const chain: Record<string, unknown> = {};
      for (const m of ['eq', 'is', 'not', 'order', 'limit']) {
        chain[m] = (...args: unknown[]) => {
          selectCalls.push([m, ...args]);
          return m === 'limit'
            ? Promise.resolve(
                opts.selectError
                  ? { data: null, error: opts.selectError }
                  : { data: opts.rows ?? [], error: null }
              )
            : chain;
        };
      }
      return chain;
    },
    update: (values: unknown) => {
      const call = { values, filters: [] as Array<[string, ...unknown[]]> };
      updateCalls.push(call);
      const chain: Record<string, unknown> = {};
      const result = () => {
        const id = call.filters.find((f) => f[0] === 'eq' && f[1] === 'id')?.[2] as string;
        const isTouch = (call.values as { hold_released_at: unknown }).hold_released_at === null;
        const error = (isTouch ? opts.touchErrors : opts.markErrors)?.[id] ?? null;
        return Promise.resolve({ error });
      };
      for (const m of ['eq', 'is']) {
        chain[m] = (...args: unknown[]) => {
          call.filters.push([m, ...args]);
          return call.filters.length === 3 ? result() : chain;
        };
      }
      return chain;
    },
  }));

  return { supabase: { from } as unknown as SupabaseClient, select, selectCalls, updateCalls };
}

const rows = (...ids: string[]) => ids.map((id) => ({ id, stripe_payment_intent_id: `pi_${id}` }));

beforeEach(() => {
  vi.mocked(releaseHold).mockReset();
  vi.mocked(refundLatePayment).mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('releaseHolds', () => {
  it('selects up to 50 cancelled manual-capture bookings with an unreleased, unconfirmed hold', async () => {
    const h = makeSupabase({ rows: [] });

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 0, failed: 0 });

    expect(h.selectCalls).toEqual([
      ['eq', 'status', 'cancelled'],
      ['eq', 'capture_method', 'manual'],
      ['is', 'confirmed_at', null],
      ['is', 'hold_released_at', null],
      ['not', 'stripe_payment_intent_id', 'is', null],
      ['order', 'updated_at', { ascending: true }],
      ['limit', 50],
    ]);
    expect(h.selectCalls.some((c) => c.includes('authorized_at'))).toBe(false);
  });

  it('cancels a held intent and marks the booking released', async () => {
    const h = makeSupabase({ rows: rows('b1') });
    vi.mocked(releaseHold).mockResolvedValue('canceled');

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 1, failed: 0 });

    expect(releaseHold).toHaveBeenCalledWith('pi_b1', 'b1', stripe);
    expect(refundLatePayment).not.toHaveBeenCalled();
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0].values).toEqual({ hold_released_at: expect.any(String) });
    expect(h.updateCalls[0].filters).toEqual([
      ['eq', 'id', 'b1'],
      ['is', 'hold_released_at', null],
      ['eq', 'status', 'cancelled'],
    ]);
  });

  it('refunds a payment that already succeeded, then marks the booking', async () => {
    const h = makeSupabase({ rows: rows('b1') });
    vi.mocked(releaseHold).mockResolvedValue('succeeded');
    vi.mocked(refundLatePayment).mockResolvedValue();

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 1, failed: 0 });

    expect(refundLatePayment).toHaveBeenCalledWith('pi_b1', 'b1', stripe);
    expect(h.updateCalls).toHaveLength(1);
  });

  it('does not mark a booking whose refund fails, and carries on', async () => {
    const h = makeSupabase({ rows: rows('b1', 'b2') });
    vi.mocked(releaseHold).mockResolvedValueOnce('succeeded').mockResolvedValueOnce('canceled');
    vi.mocked(refundLatePayment).mockRejectedValue(new Error('refund down'));

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 1, failed: 1 });

    expect(h.updateCalls.map((c) => [c.values, c.filters[0][2]])).toEqual([
      [{ hold_released_at: null }, 'b1'],
      [{ hold_released_at: expect.any(String) }, 'b2'],
    ]);
  });

  it('logs one failure and still processes the rest, without marking the failed one', async () => {
    const h = makeSupabase({ rows: rows('b1', 'b2', 'b3') });
    vi.mocked(releaseHold)
      .mockResolvedValueOnce('canceled')
      .mockRejectedValueOnce(new Error('stripe down'))
      .mockResolvedValueOnce('canceled');

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 2, failed: 1 });

    expect(releaseHold).toHaveBeenCalledTimes(3);
    expect(h.updateCalls.map((c) => [c.values, c.filters[0][2]])).toEqual([
      [{ hold_released_at: expect.any(String) }, 'b1'],
      [{ hold_released_at: null }, 'b2'],
      [{ hold_released_at: expect.any(String) }, 'b3'],
    ]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1); // the summary
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain('b2');
    expect(logged).not.toContain('stripe down');
  });

  it('marks a booking whose intent Stripe does not know, so it leaves the sweep', async () => {
    const h = makeSupabase({ rows: rows('b1') });
    const actual = await vi.importActual<typeof import('../../lib/releaseHold')>(
      '../../lib/releaseHold'
    );
    vi.mocked(releaseHold).mockImplementation(actual.releaseHold);
    const missing = new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      code: 'resource_missing',
      message: 'No such payment_intent',
    });
    const cancel = vi.fn().mockRejectedValue(missing);
    const retrieve = vi.fn().mockRejectedValue(missing);

    await expect(
      releaseHolds(h.supabase, { paymentIntents: { cancel, retrieve } } as unknown as Stripe)
    ).resolves.toEqual({ released: 1, failed: 0 });

    expect(refundLatePayment).not.toHaveBeenCalled();
    expect(h.updateCalls.map((c) => c.values)).toEqual([{ hold_released_at: expect.any(String) }]);
  });

  it('moves a failed booking to the back of the queue with a guarded no-op update', async () => {
    const h = makeSupabase({ rows: rows('b1') });
    vi.mocked(releaseHold).mockRejectedValue(new Error('stripe down'));

    await releaseHolds(h.supabase, stripe);

    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0].values).toEqual({ hold_released_at: null });
    expect(h.updateCalls[0].filters).toEqual([
      ['eq', 'id', 'b1'],
      ['is', 'hold_released_at', null],
      ['eq', 'status', 'cancelled'],
    ]);
  });

  it('keeps going when moving a failed booking back fails', async () => {
    const h = makeSupabase({ rows: rows('b1', 'b2'), touchErrors: { b1: { message: 'db down' } } });
    vi.mocked(releaseHold).mockRejectedValueOnce(new Error('stripe down')).mockResolvedValueOnce('canceled');

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 1, failed: 1 });

    expect(releaseHold).toHaveBeenCalledTimes(2);
  });

  it('counts a failed mark as failed', async () => {
    const h = makeSupabase({ rows: rows('b1', 'b2'), markErrors: { b1: { message: 'db down' } } });
    vi.mocked(releaseHold).mockResolvedValue('canceled');

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 1, failed: 1 });
  });

  it('logs the failed select once and does not throw', async () => {
    const h = makeSupabase({ selectError: { message: 'db down' } });

    await expect(releaseHolds(h.supabase, stripe)).resolves.toEqual({ released: 0, failed: 0 });

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(releaseHold).not.toHaveBeenCalled();
  });

  it('stays silent when there is nothing to do', async () => {
    const h = makeSupabase({ rows: [] });

    await releaseHolds(h.supabase, stripe);

    expect(console.log).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('startReleaseHolds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs at start-up and every 5 minutes until stopped', async () => {
    const run = vi.fn().mockResolvedValue({ released: 0, failed: 0 });
    const stop = startReleaseHolds(run);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(3);

    stop();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('never overlaps runs', async () => {
    let finish: () => void = () => {};
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const stop = startReleaseHolds(run);

    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it('catches a throwing run and keeps going', async () => {
    const run = vi.fn().mockRejectedValue(new Error('boom'));
    const stop = startReleaseHolds(run);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledTimes(2);
    stop();
  });

  it('unrefs its timer so it never keeps the process alive', () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as never);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    startReleaseHolds(vi.fn().mockResolvedValue(undefined))();

    expect(spy).toHaveBeenCalled();
    expect(unref).toHaveBeenCalled();
  });
});
