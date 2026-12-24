import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resendMock } = vi.hoisted(() => ({
  resendMock: { getResend: vi.fn() },
}));

vi.mock('../resend', () => resendMock);

import {
  sendBookingConfirmationEmail,
  sendBookingRequestEmails,
  sendCancellationEmails,
  sendRequestClosedEmail,
} from '../email';

const send = vi.fn();

const data = {
  bookingId: 'booking-123',
  buyerEmail: 'buyer@example.com',
  buyerName: 'Buyer <i>User</i>',
  sellerEmail: 'seller@example.com',
  sellerName: "Seller O'Neil",
  listingTitle: '<b>Loft & Co</b>',
  slotStart: '2026-08-01T10:00:00.000Z',
  slotEnd: '2026-08-01T12:00:00.000Z',
  timeZone: 'Asia/Manila',
  amountCents: 8500,
};

/** Whitespace between tags is not visible, so it is not part of the contract. */
function normalise(html: unknown): unknown {
  return typeof html === 'string' ? html.replace(/\s+/g, ' ').replace(/> </g, '><').trim() : html;
}

/** Every Resend call as `[payload, options]`, html whitespace-normalised. */
function sentMessages() {
  return send.mock.calls.map(([payload, options]) => [
    { ...payload, html: normalise(payload.html) },
    options,
  ]);
}

beforeEach(() => {
  delete process.env.FROM_EMAIL;
  resendMock.getResend.mockReset();
  send.mockReset();
  send.mockResolvedValue({ data: { id: 'email-id' }, error: null });
  resendMock.getResend.mockReturnValue({ emails: { send } });
});

describe('email output is pinned', () => {
  it('confirmation emails', async () => {
    await sendBookingConfirmationEmail(data);
    expect(sentMessages()).toMatchSnapshot();
  });

  it.each(['buyer', 'seller'] as const)('cancellation emails cancelled by %s', async (cancelledBy) => {
    await sendCancellationEmails({ ...data, cancelledBy });
    expect(sentMessages()).toMatchSnapshot();
  });

  it('request sent emails', async () => {
    await sendBookingRequestEmails({ ...data, respondBy: '2026-07-30T09:30:00.000Z' });
    expect(sentMessages()).toMatchSnapshot();
  });

  it.each(['declined', 'expired', 'payment_failed', 'payment_refunded'] as const)(
    'request closed emails for %s',
    async (reason) => {
      await sendRequestClosedEmail({ ...data, reason });
      expect(sentMessages()).toMatchSnapshot();
    }
  );
});
