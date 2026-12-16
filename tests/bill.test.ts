import { afterAll, beforeAll, expect, it } from 'vitest';
import { addBillEntry, getBill } from '../src/api/bill';
import { logActivity } from '../src/api/bookings';
import { acceptedBooking, createTestEnv, lender, renter, requestedBooking, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

it('a request bills rent per day and shipping', async () => {
  const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000, days: 3, shippingFee: 5_000 });
  const bill = await getBill(deps, renter, { bookingId });
  expect(bill.entries.map((e) => [e.kind, e.amount])).toEqual([
    ['RENT', 60_000],
    ['SHIPPING', 5_000],
  ]);
  expect(bill.chargesTotal).toBe(65_000);
});

it('the lender adds damage and a discount; the renter is told', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000 });
  await logActivity(deps, lender, { bookingId, type: 'handover' });
  await addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 30_000, note: 'scratched lens' });
  const { chargesTotal } = await addBillEntry(deps, lender, { bookingId, kind: 'ADJUSTMENT', amount: -5_000, note: 'sorry for the late delivery' });
  expect(chargesTotal).toBe(50_000);
  expect((await getBill(deps, lender, { bookingId })).byKind).toEqual({ RENT: 20_000, SHIPPING: 5_000, DAMAGE: 30_000, ADJUSTMENT: -5_000 });

  await runWorkers(deps);
  const { rows } = await deps.pool.query(`SELECT body FROM notifications WHERE booking_id = $1 AND kind = 'bill_changed' ORDER BY id`, [bookingId]);
  expect(rows.map((r) => r.body)).toEqual(['The lender updated your bill (DAMAGE ฿300.00).', 'The lender updated your bill (ADJUSTMENT -฿50.00).']);
});

it('refuses entries the lender may not add', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  expect(await code(addBillEntry(deps, renter, { bookingId, kind: 'DAMAGE', amount: 1_000 }))).toBe('FORBIDDEN');
  expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'RENT', amount: 1_000 }))).toBe('BAD_REQUEST');
  expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: -1_000 }))).toBe('BAD_REQUEST');
  expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'ADJUSTMENT', amount: -50_000 }))).toBe('BAD_REQUEST');
  expect((await getBill(deps, lender, { bookingId })).chargesTotal).toBe(20_000);
});

it('a request awaiting approval cannot be billed extra', async () => {
  const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
  expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 1_000 }))).toBe('CONFLICT');
});
