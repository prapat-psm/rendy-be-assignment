import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { logActivity } from '../src/api/bookings';
import { getPaymentSummary, settleBooking, startPayment } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import type { ProviderEvent } from '../src/infra/provider/types';
import {
  acceptedBooking,
  chargeDamage,
  createTestEnv,
  deliverWebhooks,
  lender,
  payRent,
  renter,
  runWorkers,
  type TestDeps,
} from '../src/dev/scenario';

/** BE-1: deposit webhooks of one checkout share a whole-second `created` and arrive in any order. */
let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const permutations = <T>(xs: T[]): T[][] =>
  xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));

/** A paid booking whose deposit checkout is done; the deposit's webhooks are returned undelivered. */
async function depositCheckedOut(): Promise<{ bookingId: string; intentId: string; events: ProviderEvent[] }> {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
  await payRent(deps, bookingId);
  const started = await startPayment(deps, renter, { bookingId, purpose: 'DEPOSIT', requestId: randomUUID() });
  await deps.provider.completeCheckout(started.intentId);
  const events = deps.provider.takeEvents();
  expect(new Set(events.map((e) => e.created)).size).toBe(1);
  return { bookingId, intentId: started.intentId, events };
}

const depositLabel = async (bookingId: string) => (await getPaymentSummary(deps, renter, { bookingId })).charges.find((c) => c.purpose === 'DEPOSIT')?.label;

async function returnAndSettleWithDamage(bookingId: string, damage: number) {
  await logActivity(deps, lender, { bookingId, type: 'handover' });
  await logActivity(deps, lender, { bookingId, type: 'return_confirmed' });
  await runWorkers(deps);
  await chargeDamage(deps, bookingId, damage);
  return settleBooking(deps, lender, { bookingId });
}

describe('deposit webhooks of the same second, in any order', () => {
  it('the order from the support ticket shows "Deposit held" and settlement takes the damage from the hold', async () => {
    const { bookingId, events } = await depositCheckedOut();
    // Received newest first: amount_capturable_updated, processing, created.
    for (const e of [...events].reverse()) expect((await handleProviderWebhook(deps, e)).status).toBe(200);
    expect(events.map((e) => e.type).reverse()).toEqual([
      'payment_intent.amount_capturable_updated',
      'payment_intent.processing',
      'payment_intent.created',
    ]);
    expect(await depositLabel(bookingId)).toBe('Deposit held');

    const s = await returnAndSettleWithDamage(bookingId, 30_000);
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 30_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
    await deliverWebhooks(deps);
    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect(summary.deposit).toEqual({ placed: 100_000, captured: 30_000, released: 70_000, held: 0 });
  });

  it('every delivery order ends in "Deposit held"', async () => {
    for (const order of permutations([0, 1, 2])) {
      const { bookingId, events } = await depositCheckedOut();
      for (const i of order) await handleProviderWebhook(deps, events[i]!);
      expect({ order, label: await depositLabel(bookingId) }).toEqual({ order, label: 'Deposit held' });
    }
  });

  it('a redelivered older event does not move a held deposit back', async () => {
    const { bookingId, events } = await depositCheckedOut();
    for (const e of events) await handleProviderWebhook(deps, e);
    await handleProviderWebhook(deps, { ...events[1]!, id: `evt_${randomUUID()}` });
    expect(await depositLabel(bookingId)).toBe('Deposit held');
  });
});
