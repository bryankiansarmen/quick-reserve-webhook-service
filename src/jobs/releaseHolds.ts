import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import { log } from '../lib/log';
import { refundLatePayment } from '../lib/refundLatePayment';
import { releaseHold } from '../lib/releaseHold';

const BATCH_SIZE = 50;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

interface HeldBooking {
  id: string;
  stripe_payment_intent_id: string;
}

/**
 * Release the card hold of every cancelled request-to-book booking that still
 * has one. A cron job in Postgres cannot call Stripe, and a decline can fail to
 * reach it, so this finishes both. It also closes a checkout abandoned before
 * the card was entered, so that it can no longer be paid.
 *
 * Bookings are handled one at a time. A failure is logged and left unmarked;
 * the next run repeats it, which is safe because releasing is idempotent.
 */
export async function releaseHolds(
  supabase: SupabaseClient,
  stripe: Stripe
): Promise<{ released: number; failed: number }> {
  const { data, error } = await supabase
    .from('bookings')
    .select('id, stripe_payment_intent_id')
    .eq('status', 'cancelled')
    .eq('capture_method', 'manual')
    .is('confirmed_at', null)
    .is('hold_released_at', null)
    .not('stripe_payment_intent_id', 'is', null)
    .order('updated_at', { ascending: true })
    .limit(BATCH_SIZE);

  if (error) {
    log('error', 'holds.sweep_select_failed', { code: error.code });
    return { released: 0, failed: 0 };
  }

  let released = 0;
  let failed = 0;

  for (const booking of (data ?? []) as HeldBooking[]) {
    try {
      const outcome = await releaseHold(booking.stripe_payment_intent_id, booking.id, stripe);
      if (outcome === 'succeeded') {
        await refundLatePayment(booking.stripe_payment_intent_id, booking.id, stripe);
      }

      const { error: markError } = await supabase
        .from('bookings')
        .update({ hold_released_at: new Date().toISOString() })
        .eq('id', booking.id)
        .is('hold_released_at', null)
        .eq('status', 'cancelled');
      if (markError) {
        throw new Error('Could not mark the hold as released');
      }
      released += 1;
    } catch {
      failed += 1;
      log('error', 'holds.release_failed', { bookingId: booking.id });
    }
  }

  if (released > 0 || failed > 0) {
    log(failed > 0 ? 'warn' : 'info', 'holds.sweep_done', { released, failed });
  }
  return { released, failed };
}

/**
 * Run `run` now and then every 5 minutes, never overlapping and never
 * throwing. The timer does not keep the process alive. Returns a function that
 * stops further runs.
 */
export function startReleaseHolds(
  run: () => Promise<unknown>,
  intervalMs: number = SWEEP_INTERVAL_MS
): () => void {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch {
      log('error', 'holds.sweep_crashed', {});
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
