import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getBooking, logActivity, requestBooking } from '../src/api/bookings';
import { createListing } from '../src/api/listings';
import { acceptedBooking, createTestEnv, lender, payRent, renter, requestedBooking, runWorkers, stranger, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

describe('a booking from request to return', () => {
  it('moves through its phases and offers the right actions', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
    expect((await getBooking(deps, lender, { bookingId })).availableActions).toContain('accept');

    await logActivity(deps, lender, { bookingId, type: 'accept' });
    await payRent(deps, bookingId);
    await logActivity(deps, lender, { bookingId, type: 'handover' });
    await logActivity(deps, renter, { bookingId, type: 'note', note: 'Arrived, thanks!' });
    await logActivity(deps, lender, { bookingId, type: 'return_confirmed' });

    const view = await getBooking(deps, renter, { bookingId });
    expect(view.phase).toBe('returned');
    expect(view.activities.map((a) => a.type)).toEqual(['request', 'accept', 'handover', 'note', 'return_confirmed']);
    expect(view.settlementStatus).toBe('OPEN');
  });

  it('tells the renter their booking was approved', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await runWorkers(deps);
    const { rows } = await deps.pool.query('SELECT user_id, kind FROM notifications WHERE booking_id = $1', [bookingId]);
    expect(rows).toEqual([{ user_id: renter.userId, kind: 'booking_accepted' }]);
  });
});

describe('who may do what', () => {
  it('only the lender decides on a request', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
    expect(await code(logActivity(deps, renter, { bookingId, type: 'accept' }))).toBe('FORBIDDEN');
    expect(await code(logActivity(deps, stranger, { bookingId, type: 'note' }))).toBe('FORBIDDEN');
    expect(await code(logActivity(deps, lender, { bookingId, type: 'settle' }))).toBe('FORBIDDEN');
  });

  it('a renter cannot cancel a paid booking; the lender can', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await payRent(deps, bookingId);
    expect(await code(logActivity(deps, renter, { bookingId, type: 'cancel' }))).toBe('FORBIDDEN');
    expect(await code(logActivity(deps, lender, { bookingId, type: 'cancel', note: 'item broke before pickup' }))).toBe('ok');
    expect((await getBooking(deps, renter, { bookingId })).phase).toBe('cancelled');
  });

  it('a renter can cancel an unpaid request', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });
    expect((await getBooking(deps, lender, { bookingId })).phase).toBe('cancelled');
  });

  it('nobody books their own listing, and dates cannot be double-booked', async () => {
    const listing = await createListing(deps, lender, { title: 'Drone', category: 'camera', pricePerDay: 50_000 });
    expect(await code(requestBooking(deps, lender, { listingId: listing.id, startDate: '2026-05-01', endDate: '2026-05-02' }))).toBe('FORBIDDEN');
    const { bookingId } = await requestBooking(deps, renter, { listingId: listing.id, startDate: '2026-05-01', endDate: '2026-05-03' });
    await logActivity(deps, lender, { bookingId, type: 'accept' });
    expect(await code(requestBooking(deps, stranger, { listingId: listing.id, startDate: '2026-05-03', endDate: '2026-05-04' }))).toBe('CONFLICT');
  });
});
