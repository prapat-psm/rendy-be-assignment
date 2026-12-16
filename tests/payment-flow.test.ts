import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getPaymentSummary, startPayment } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import { acceptedBooking, createTestEnv, deliverWebhooks, holdDeposit, lender, payRent, renter, requestedBooking, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

it('the renter pays rent and shipping, and the deposit is held on the card', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
  expect((await getPaymentSummary(deps, renter, { bookingId })).message).toBe('Pay ฿250.00 to confirm your booking.');

  await payRent(deps, bookingId);
  await holdDeposit(deps, bookingId);

  const summary = await getPaymentSummary(deps, renter, { bookingId });
  expect([summary.chargesTotal, summary.paid, summary.netPaid, summary.balanceDue]).toEqual([25_000, 25_000, 25_000, 0]);
  expect(summary.deposit).toEqual({ placed: 100_000, captured: 0, released: 0, held: 100_000 });
  expect(summary.charges.map((c) => [c.purpose, c.amount, c.status, c.label])).toEqual([
    ['RENT', 25_000, 'succeeded', 'Paid'],
    ['DEPOSIT', 100_000, 'requires_capture', 'Deposit held'],
  ]);
  expect(summary.platformFee).toBeUndefined();
  expect((await getPaymentSummary(deps, lender, { bookingId })).platformFee).toBe(2_500);
});

it('a repeated checkout request returns the same payment', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  const requestId = randomUUID();
  const a = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId });
  const b = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId });
  expect(b).toEqual(a);
});

it('nothing can be paid before the lender accepts, and only the renter pays', async () => {
  const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
  expect(await code(startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() }))).toBe('CONFLICT');
  expect(await code(startPayment(deps, lender, { bookingId, purpose: 'RENT', requestId: randomUUID() }))).toBe('FORBIDDEN');
});

it('webhooks delivered twice change nothing', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  const started = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
  await deps.provider.completeCheckout(started.intentId);
  const events = deps.provider.takeEvents();
  const results = [];
  for (const e of [...events, ...events]) results.push((await handleProviderWebhook(deps, e)).body.result);
  expect(results.slice(events.length)).toEqual(events.map(() => 'duplicate'));
  expect((await getPaymentSummary(deps, renter, { bookingId })).paid).toBe(20_000);
  expect(await deliverWebhooks(deps)).toEqual([]);
});
