import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getPaymentSummary, startPayment } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import { acceptedBooking, createTestEnv, deliverWebhooks, lender, payRent, renter, type TestDeps } from '../src/dev/scenario';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

it('a refund made from the provider dashboard is booked and flagged for ops', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  const rent = await payRent(deps, bookingId);
  const refund = await deps.provider.dashboardRefund(rent.intentId, 5_000);
  await deliverWebhooks(deps);

  const { rows } = await deps.pool.query('SELECT refund_id, amount FROM outside_refunds WHERE booking_id = $1', [bookingId]);
  expect(rows).toEqual([{ refund_id: refund.id, amount: 5_000 }]);
  const summary = await getPaymentSummary(deps, lender, { bookingId });
  expect([summary.refunded, summary.netPaid, summary.platformFee]).toEqual([5_000, 15_000, 1_500]);
});

it('a refund that arrives before its payment is asked for again, then booked', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  const started = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
  await deps.provider.completeCheckout(started.intentId);
  const paymentEvents = deps.provider.takeEvents();
  await deps.provider.dashboardRefund(started.intentId, 20_000);
  const [refundEvent] = deps.provider.takeEvents();

  expect((await handleProviderWebhook(deps, refundEvent!)).status).toBe(500);
  for (const e of paymentEvents) await handleProviderWebhook(deps, e);
  expect((await handleProviderWebhook(deps, refundEvent!)).status).toBe(200);
  expect((await getPaymentSummary(deps, renter, { bookingId })).netPaid).toBe(0);
});

it('a refund that fails later is reversed', async () => {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
  const rent = await payRent(deps, bookingId);
  const refund = await deps.provider.dashboardRefund(rent.intentId, 20_000);
  await deliverWebhooks(deps);
  await deps.provider.failRefund(refund.id);
  await deliverWebhooks(deps);
  const summary = await getPaymentSummary(deps, lender, { bookingId });
  expect([summary.refunded, summary.netPaid, summary.platformFee]).toEqual([0, 20_000, 2_000]);
});

it('events for payment intents we never created are ignored', async () => {
  const pi = await deps.provider.createPaymentIntent({ amount: 100, captureMethod: 'automatic', applicationFeeAmount: null, metadata: {} });
  const res = await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.succeeded', pi));
  expect(res).toEqual({ status: 200, body: { result: 'ignored' } });
});
