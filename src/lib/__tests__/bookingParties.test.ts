import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadBookingParties } from '../bookingParties';

const BOOKING_ID = 'booking-123';
const BUYER_ID = 'buyer-1';
const SELLER_ID = 'seller-2';

const BOOKING_ROW = {
  id: BOOKING_ID,
  status: 'confirmed',
  amount_cents: 8500,
  buyer_id: BUYER_ID,
  slot: { start_time: '2026-08-01T10:00:00.000Z', end_time: '2026-08-01T12:00:00.000Z' },
  buyer: { full_name: 'Buyer User' },
  listing: {
    title: 'Sunlit Photography Studio',
    time_zone: 'America/New_York',
    seller_id: SELLER_ID,
    seller: { full_name: 'Seller User' },
  },
};

interface Options {
  bookingResult?: { data: unknown; error: { message: string } | null };
  buyerUserResult?: unknown;
  sellerUserResult?: unknown;
}

function createFake(options: Options = {}) {
  const maybeSingle = vi
    .fn()
    .mockResolvedValue(options.bookingResult ?? { data: BOOKING_ROW, error: null });
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  const getUserById = vi.fn((id: string) =>
    Promise.resolve(
      id === BUYER_ID
        ? (options.buyerUserResult ?? { data: { user: { email: 'buyer@example.com' } }, error: null })
        : (options.sellerUserResult ?? { data: { user: { email: 'seller@example.com' } }, error: null })
    )
  );
  const supabase = { from, auth: { admin: { getUserById } } } as unknown as SupabaseClient;
  return { supabase, from, select, eq, maybeSingle, getUserById };
}

function captureLogs() {
  const spies = [
    vi.spyOn(console, 'log'),
    vi.spyOn(console, 'warn'),
    vi.spyOn(console, 'error'),
  ];
  return () => spies.flatMap((spy) => spy.mock.calls.map(([line]) => JSON.parse(String(line))));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadBookingParties', () => {
  it('maps every field from one bookings query and two auth lookups', async () => {
    const fake = createFake();

    const parties = await loadBookingParties(BOOKING_ID, fake.supabase);

    expect(parties).toEqual({
      bookingId: BOOKING_ID,
      status: 'confirmed',
      buyerEmail: 'buyer@example.com',
      buyerName: 'Buyer User',
      sellerEmail: 'seller@example.com',
      sellerName: 'Seller User',
      listingTitle: 'Sunlit Photography Studio',
      timeZone: 'America/New_York',
      slotStart: '2026-08-01T10:00:00.000Z',
      slotEnd: '2026-08-01T12:00:00.000Z',
      amountCents: 8500,
    });
    expect(fake.from).toHaveBeenCalledTimes(1);
    expect(fake.from).toHaveBeenCalledWith('bookings');
    expect(fake.select).toHaveBeenCalledWith(expect.stringMatching(/listing:listings\([^()]*\btime_zone\b/));
    expect(fake.eq).toHaveBeenCalledWith('id', BOOKING_ID);
    expect(fake.getUserById).toHaveBeenCalledTimes(2);
    expect(fake.getUserById).toHaveBeenCalledWith(BUYER_ID);
    expect(fake.getUserById).toHaveBeenCalledWith(SELLER_ID);
  });

  it('returns null and logs when the booking does not exist', async () => {
    const fake = createFake({ bookingResult: { data: null, error: null } });
    const logs = captureLogs();

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).resolves.toBeNull();

    expect(logs()).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'booking_parties.booking_not_found' })
    );
    expect(fake.getUserById).not.toHaveBeenCalled();
  });

  it.each([
    ['slot', { slot: null }],
    ['buyer profile', { buyer: null }],
    ['listing', { listing: null }],
    ['seller profile', { listing: { ...BOOKING_ROW.listing, seller: null } }],
  ])('returns null when the %s is missing', async (_name, override) => {
    const fake = createFake({ bookingResult: { data: { ...BOOKING_ROW, ...override }, error: null } });
    const logs = captureLogs();

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).resolves.toBeNull();

    expect(logs()).toContainEqual(expect.objectContaining({ level: 'warn' }));
  });

  it.each([
    ['buyer', { buyerUserResult: { data: { user: { email: null } }, error: null } }],
    ['seller', { sellerUserResult: { data: { user: null }, error: null } }],
  ])('returns null, without logging the address, when the %s email is missing', async (_name, options) => {
    const fake = createFake(options);
    const logs = captureLogs();

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).resolves.toBeNull();

    const lines = JSON.stringify(logs());
    expect(lines).toContain('booking_parties.email_missing');
    expect(lines).not.toContain('@');
  });

  it.each(['buyer', 'seller'])('returns null when the auth user of the %s is gone (404)', async (who) => {
    const gone = { data: { user: null }, error: { message: 'User not found', status: 404 } };
    const fake = createFake(who === 'buyer' ? { buyerUserResult: gone } : { sellerUserResult: gone });
    const logs = captureLogs();

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).resolves.toBeNull();

    expect(logs()).toContainEqual(
      expect.objectContaining({ level: 'warn', event: 'booking_parties.user_not_found' })
    );
  });

  it('throws on a database error, so the caller can be retried', async () => {
    const fake = createFake({ bookingResult: { data: null, error: { message: 'connection reset' } } });

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).rejects.toThrow(/connection reset/);
  });

  it.each(['buyer', 'seller'])('throws on a 500 auth error for the %s', async (who) => {
    const broken = { data: { user: null }, error: { message: 'upstream unavailable', status: 500 } };
    const fake = createFake(who === 'buyer' ? { buyerUserResult: broken } : { sellerUserResult: broken });

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).rejects.toThrow(/upstream unavailable/);
  });

  it('throws when an auth lookup itself rejects', async () => {
    const fake = createFake();
    fake.getUserById.mockRejectedValueOnce(new Error('socket hang up'));

    await expect(loadBookingParties(BOOKING_ID, fake.supabase)).rejects.toThrow(/socket hang up/);
  });
});
