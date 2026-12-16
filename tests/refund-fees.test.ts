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
});
