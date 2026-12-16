import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getBooking, logActivity } from '../src/api/bookings';
import { acceptedBooking, createTestEnv, lender, payRent, renter, requestedBooking, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));
const failure = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);
const history = async (bookingId: string) => (await getBooking(deps, lender, { bookingId })).activities.map((a) => a.type);

describe('BE-2: a booking gets one decision', () => {
  it('refuses an approve the lender taps after the renter cancelled, and the renter is not told it was approved', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });

    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'accept' }))).toBe('CONFLICT');
    expect(await history(bookingId)).toEqual(['request', 'cancel']);

    await runWorkers(deps);
    const { rows } = await deps.pool.query('SELECT kind FROM notifications WHERE booking_id = $1 AND user_id = $2', [bookingId, renter.userId]);
    expect(rows.map((r) => r.kind)).not.toContain('booking_accepted');
  });

  it('refuses an action that does not fit the phase (accept twice, decline after accept, return before handover)', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'accept' }))).toBe('CONFLICT');
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'decline' }))).toBe('CONFLICT');
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'return_confirmed' }))).toBe('CONFLICT');
    expect(await history(bookingId)).toEqual(['request', 'accept']);
  });

  it('tells a renter pressing a stale Cancel on a paid booking the lender cancelled that it has already ended', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await payRent(deps, bookingId);
    await logActivity(deps, lender, { bookingId, type: 'cancel', note: 'item broke before pickup' });

    const err = await failure(logActivity(deps, renter, { bookingId, type: 'cancel' }));
    expect(isAppError(err, 'CONFLICT')).toBe(true);
    expect(err?.message).toMatch(/already ended/i);
    expect(await history(bookingId)).toEqual(['request', 'accept', 'cancel']);
  });

  it('lets only one of two co-hosts racing approve and decline win', async () => {
    for (let round = 0; round < 5; round++) {
      const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
      const results = await Promise.all([
        outcome(logActivity(deps, lender, { bookingId, type: 'accept' })),
        outcome(logActivity(deps, lender, { bookingId, type: 'decline' })),
      ]);
      expect(results.sort()).toEqual(['CONFLICT', 'ok']);
      expect((await history(bookingId)).filter((t) => t === 'accept' || t === 'decline')).toHaveLength(1);
    }
  });
});
