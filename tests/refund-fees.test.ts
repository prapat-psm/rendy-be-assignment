import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPaymentSummary, refundRenter } from '../src/api/payments';
import { acceptedBooking, createTestEnv, deliverWebhooks, lender, payRent, type TestDeps } from '../src/dev/scenario';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

/** The platform fee the provider still keeps on a PaymentIntent: the fee taken minus what its live refunds returned. */
async function providerFeeKept(intentId: string): Promise<number> {
  const pi = await deps.provider.retrievePaymentIntent(intentId);
  let kept = pi.applicationFeeAmount ?? 0;
  for (const r of await deps.provider.listRefunds(intentId)) {
    if (r.status === 'succeeded' || r.status === 'pending') kept -= await deps.provider.refundFeeReturned(r.id);
  }
  return kept;
}

const ledgerFeeKept = async (bookingId: string) => (await getPaymentSummary(deps, lender, { bookingId })).platformFee!;

const refund = (bookingId: string, chargeId: string, amount: number) =>
  refundRenter(deps, lender, { bookingId, chargeId, amount, requestId: randomUUID() });

async function paidBooking(pricePerDay: number) {
  const { bookingId } = await acceptedBooking(deps, { pricePerDay });
  const rent = await payRent(deps, bookingId);
  return { bookingId, ...rent };
}

describe('platform fee returned on refunds (BE-4)', () => {
  it('a booking refunded in three parts keeps no fee (฿100.01 as ฿33.33 + ฿33.33 + ฿33.35)', async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_001);
    await refund(bookingId, chargeId, 3_333);
    await refund(bookingId, chargeId, 3_333);
    await refund(bookingId, chargeId, 3_335);
    await deliverWebhooks(deps);

    const summary = await getPaymentSummary(deps, lender, { bookingId });
    expect([summary.refunded, summary.netPaid, summary.platformFee]).toEqual([10_001, 0, 0]);
    expect(await providerFeeKept(intentId)).toBe(0);
  });

  it('when every refund fails, the last one to fail takes back the remainder it returned', async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_001);
    const ids = [];
    for (const amount of [3_333, 3_333, 3_335]) ids.push((await refund(bookingId, chargeId, amount)).refundId);
    await deliverWebhooks(deps);
    for (const id of ids) await deps.provider.failRefund(id);
    await deliverWebhooks(deps);

    expect(await providerFeeKept(intentId)).toBe(1_000);
    expect(await ledgerFeeKept(bookingId)).toBe(1_000);
  });

  it('refund webhooks that arrive newest first are recorded with the fee the provider returned', async () => {
    const { bookingId, intentId } = await paidBooking(10_001);
    // Two of our refunds whose own recording never ran (say the process died right after the provider call).
    const metadata = { lendlotRequestedBy: lender.userId };
    await deps.provider.createRefund({ intentId, amount: 3_333, metadata }); // returns 333
    const last = await deps.provider.createRefund({ intentId, amount: 6_668, metadata }); // empties the charge: returns 667
    await deliverWebhooks(deps, { order: 'reverse' });
    expect(await ledgerFeeKept(bookingId)).toBe(0);

    await deps.provider.failRefund(last.id);
    await deliverWebhooks(deps);
    expect(await providerFeeKept(intentId)).toBe(667);
    expect(await ledgerFeeKept(bookingId)).toBe(667);
  });

  it("if the provider can't say what fee it returned, our refund is still recorded, using the provider's rule", async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_001);
    await refund(bookingId, chargeId, 3_333);
    const read = deps.provider.refundFeeReturned;
    deps.provider.refundFeeReturned = async () => {
      throw new Error('provider unavailable');
    };
    try {
      await refund(bookingId, chargeId, 6_668);
    } finally {
      deps.provider.refundFeeReturned = read;
    }
    await deliverWebhooks(deps);
    expect(await providerFeeKept(intentId)).toBe(0);
    expect(await ledgerFeeKept(bookingId)).toBe(0);
  });
});
