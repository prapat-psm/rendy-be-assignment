import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getPaymentSummary, refundRenter } from '../src/api/payments';
import { acceptedBooking, createTestEnv, deliverWebhooks, lender, payRent, renter, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

it('the lender refunds the renter in full and the platform fee comes back', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 10_000 });
  const rent = await payRent(deps, bookingId);
  await refundRenter(deps, lender, { bookingId, chargeId: rent.chargeId, amount: 10_000, requestId: randomUUID() });
  await deliverWebhooks(deps);

  const summary = await getPaymentSummary(deps, lender, { bookingId });
  expect([summary.paid, summary.refunded, summary.netPaid, summary.platformFee]).toEqual([10_000, 10_000, 0, 0]);
});

it('a partial refund gives back its share of the fee', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 10_000 });
  const rent = await payRent(deps, bookingId);
  await refundRenter(deps, lender, { bookingId, chargeId: rent.chargeId, amount: 4_000, requestId: randomUUID() });
  expect((await getPaymentSummary(deps, lender, { bookingId })).platformFee).toBe(600);
});

it('refuses to refund more than was paid, and only the lender refunds', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 10_000 });
  const rent = await payRent(deps, bookingId);
  expect(await code(refundRenter(deps, lender, { bookingId, chargeId: rent.chargeId, amount: 10_001, requestId: randomUUID() }))).toBe('BAD_REQUEST');
  expect(await code(refundRenter(deps, renter, { bookingId, chargeId: rent.chargeId, amount: 100, requestId: randomUUID() }))).toBe('FORBIDDEN');
});

it('a refund already made from the dashboard is counted before ours', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 10_000 });
  const rent = await payRent(deps, bookingId);
  await deps.provider.dashboardRefund(rent.intentId, 6_000);
  deps.provider.takeEvents(); // the dashboard refund's webhook has not arrived yet
  expect(await code(refundRenter(deps, lender, { bookingId, chargeId: rent.chargeId, amount: 5_000, requestId: randomUUID() }))).toBe('BAD_REQUEST');
  await refundRenter(deps, lender, { bookingId, chargeId: rent.chargeId, amount: 4_000, requestId: randomUUID() });
  const summary = await getPaymentSummary(deps, lender, { bookingId });
  expect([summary.refunded, summary.netPaid]).toEqual([10_000, 0]);
});
