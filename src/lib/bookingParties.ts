import type { SupabaseClient } from '@supabase/supabase-js';

import type { BookingConfirmationEmailData } from './email';
import { log } from './log';

export type BookingParties = BookingConfirmationEmailData & { status: string };

interface BookingRow {
  id: string;
  status: string;
  amount_cents: number;
  buyer_id: string;
  slot: { start_time: string; end_time: string } | null;
  buyer: { full_name: string } | null;
  listing: {
    title: string;
    time_zone: string;
    seller_id: string;
    seller: { full_name: string } | null;
  } | null;
}

/**
 * Load a booking with everything the emails need: slot, listing, both
 * parties' names and both parties' addresses.
 *
 * Returns null for a permanent gap (missing booking, row or address), which
 * it has already logged: a retry cannot fix it. Throws when the failure may
 * be transient (database error, auth service error), so the caller returns
 * non-2xx and the sender retries. Logs carry ids, never addresses.
 */
export async function loadBookingParties(
  bookingId: string,
  supabase: SupabaseClient
): Promise<BookingParties | null> {
  const { data, error } = await supabase
    .from('bookings')
    .select(
      `id, status, amount_cents, buyer_id,
       slot:availability_slots(start_time, end_time),
       buyer:profiles(full_name),
       listing:listings(title, time_zone, seller_id, seller:profiles(full_name))`
    )
    .eq('id', bookingId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to load booking ${bookingId}: ${error.message}`);
  }
  if (!data) {
    log('warn', 'booking_parties.booking_not_found', { bookingId });
    return null;
  }

  const booking = data as unknown as BookingRow;
  const { slot, buyer, listing } = booking;
  if (!slot || !buyer || !listing || !listing.seller) {
    log('warn', 'booking_parties.row_missing', {
      bookingId,
      slot: Boolean(slot),
      buyerProfile: Boolean(buyer),
      listing: Boolean(listing),
      sellerProfile: Boolean(listing?.seller),
    });
    return null;
  }

  const [buyerEmail, sellerEmail] = await Promise.all([
    loadEmail(booking.buyer_id, bookingId, 'buyer', supabase),
    loadEmail(listing.seller_id, bookingId, 'seller', supabase),
  ]);
  if (!buyerEmail || !sellerEmail) {
    return null;
  }

  return {
    bookingId: booking.id,
    status: booking.status,
    buyerEmail,
    buyerName: buyer.full_name,
    sellerEmail,
    sellerName: listing.seller.full_name,
    listingTitle: listing.title,
    slotStart: slot.start_time,
    slotEnd: slot.end_time,
    timeZone: listing.time_zone,
    amountCents: booking.amount_cents,
  };
}

async function loadEmail(
  userId: string,
  bookingId: string,
  party: 'buyer' | 'seller',
  supabase: SupabaseClient
): Promise<string | null> {
  const { data, error } = await supabase.auth.admin.getUserById(userId);

  if (error) {
    if (error.status === 404) {
      log('warn', 'booking_parties.user_not_found', { bookingId, party, userId });
      return null;
    }
    throw new Error(`Failed to load ${party} ${userId} for booking ${bookingId}: ${error.message}`);
  }

  const email = data.user?.email;
  if (!email) {
    log('warn', 'booking_parties.email_missing', { bookingId, party, userId });
    return null;
  }
  return email;
}
