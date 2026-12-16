import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPaymentSummary, settleBooking, startPayment } from '../src/api/payments';
import { chargeDamage, createTestEnv, deliverWebhooks, lender, renter, returnedBooking, runWorkers, acceptedBooking, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

describe('settling a returned booking', () => {
  it('releases the whole deposit when nothing was damaged', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
    const s = await settleBooking(deps, lender, { bookingId });
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['RELEASE_HOLD', 100_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
    await deliverWebhooks(deps);

    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect(summary.deposit).toEqual({ placed: 100_000, captured: 0, released: 100_000, held: 0 });
    expect([summary.balanceDue, summary.message]).toEqual([0, 'All settled. Your deposit was released.']);
  });

  it('takes damage from the deposit', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const s = await settleBooking(deps, lender, { bookingId });
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 30_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);

    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.chargesTotal, summary.netPaid, summary.balanceDue]).toEqual([55_000, 55_000, 0]);
    expect(summary.message).toBe('The lender deducted ฿300.00 from your deposit. ฿700.00 was released to your card.');
    expect((await getPaymentSummary(deps, lender, { bookingId })).platformFee).toBe(2_500 + 3_000);
  });

  it('asks the renter for what the deposit cannot cover, and closes once it is paid', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 50_000 });
    await chargeDamage(deps, bookingId, 80_000);
    const s = await settleBooking(deps, lender, { bookingId });
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 50_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED_BALANCE_DUE', 30_000]);
    await deliverWebhooks(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).message).toBe('The lender charged extra damage of ฿300.00. Please pay the balance.');

    const balance = await startPayment(deps, renter, { bookingId, purpose: 'BALANCE', requestId: randomUUID() });
    expect(balance.amount).toBe(30_000);
    await deps.provider.completeCheckout(balance.intentId);
    await deliverWebhooks(deps);

    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.settlement?.status, summary.balanceDue, summary.netPaid]).toEqual(['COMPLETED', 0, 100_000]);
  });

  it('settling twice returns the same settlement', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    const a = await settleBooking(deps, lender, { bookingId });
    const b = await settleBooking(deps, lender, { bookingId });
    expect(b.id).toBe(a.id);
    expect(deps.provider.intents.size).toBeGreaterThan(0);
  });
});

describe('who may settle, and when', () => {
  it('only the lender, and only once the item is back', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    expect(await code(settleBooking(deps, lender, { bookingId }))).toBe('CONFLICT');
    const returned = await returnedBooking(deps, { pricePerDay: 20_000 });
    expect(await code(settleBooking(deps, renter, { bookingId: returned.bookingId }))).toBe('FORBIDDEN');
  });
});

it('payment announces the settlement on the bus', async () => {
  const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
  const s = await settleBooking(deps, lender, { bookingId });
  await runWorkers(deps);
  const announced = deps.bus.published.filter((m) => m.topic === 'payment.booking.settled' && m.key === bookingId);
  expect(announced.map((m) => m.payload)).toEqual([expect.objectContaining({ bookingId, settlementId: s.id, balanceDue: 0, owed: 0 })]);
});
