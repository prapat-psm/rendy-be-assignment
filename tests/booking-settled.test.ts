import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addBillEntry } from '../src/api/bill';
import { getBooking } from '../src/api/bookings';
import { settleBooking } from '../src/api/payments';
import { createTestEnv, lender, returnedBooking, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

/** What the lender and renter can see of a booking's completion. */
async function completion(bookingId: string) {
  const view = await getBooking(deps, lender, { bookingId });
  const { rows: outbox } = await deps.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM outbox WHERE topic = 'booking.settled' AND key = $1`, [bookingId]);
  const { rows: notes } = await deps.pool.query<{ user_id: string; body: string }>(
    `SELECT user_id, body FROM notifications WHERE booking_id = $1 AND kind = 'booking_completed' ORDER BY user_id`,
    [bookingId],
  );
  return {
    phase: view.phase,
    status: view.settlementStatus,
    settleActivities: view.activities.filter((a) => a.type === 'settle').length,
    announced: outbox[0]!.n,
    notes: notes.map((n) => [n.user_id, n.body]),
  };
}

const completed = (balance = '') => ({
  phase: 'settled',
  status: 'SETTLED',
  settleActivities: 1,
  announced: 1,
  notes: [
    ['u_lender', 'The rental is complete and settled.'],
    ['u_renter', `Your rental is complete.${balance}`],
  ],
});

describe('a settled booking is completed', () => {
  it('moves to settled and tells both sides', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });

  it('tells the renter the balance the deposit did not cover', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 30_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed(' A balance of ฿200.00 is due.'));
  });

  it('locks the bill: damage can no longer be added', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 5_000 }))).toBe('CONFLICT');
  });

});
