import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { providerFeeReturned } from '../src/modules/payment/ledger.repository';
import { logger } from '../src/infra/logger';
import { getPaymentSummary, refundRenter } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import { acceptedBooking, createTestEnv, deliverWebhooks, holdDeposit, lender, payRent, type TestDeps } from '../src/dev/scenario';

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

  it('does not treat a released hold as a fee-bearing refund when the fee read fails', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 10_000, deposit: 10_000 });
    const { chargeId, intentId } = await holdDeposit(deps, bookingId);
    await deps.provider.capturePaymentIntent({ intentId, amountToCapture: 6_000, applicationFeeAmount: 600 });
    await deliverWebhooks(deps);
    const read = vi.spyOn(deps.provider, 'refundFeeReturned').mockRejectedValueOnce(new Error('timeout'));
    try {
      await refund(bookingId, chargeId, 2_000);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
    expect(await ledgerFeeKept(bookingId)).toBe(400);
    expect(await providerFeeKept(intentId)).toBe(400);
  });

  it('bounds the wait for a stalled fee lookup after money has moved', async () => {
    const { intentId } = await paidBooking(1000);
    const item = await deps.provider.dashboardRefund(intentId, 100);
    const release = deps.provider.hold('refundFeeReturned');
    vi.useFakeTimers();
    try {
      const pending = providerFeeReturned(deps, item, { fallback: true });
      await release.arrived;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toBeUndefined();
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('offers a retry before issuing a refund when a dashboard fee cannot be read', async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_000);
    await deps.provider.dashboardRefund(intentId, 1_000);
    const fee = vi.spyOn(deps.provider, 'refundFeeReturned').mockRejectedValueOnce(new Error('unavailable'));
    try {
      await expect(refund(bookingId, chargeId, 2_000)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await deps.provider.listRefunds(intentId)).toHaveLength(1);
      await refund(bookingId, chargeId, 2_000);
      expect(await deps.provider.listRefunds(intentId)).toHaveLength(2);
    } finally {
      fee.mockRestore();
    }
  });

  it('any sequence of refunds, dashboard refunds and failures keeps the ledger equal to the provider after every step', async () => {
    let seed = 4; // mulberry32, seeded so a failure can be replayed
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
    };
    for (let round = 0; round < 8; round++) {
      const price = 1_000 + rand(20_000);
      const { bookingId, chargeId, intentId } = await paidBooking(price);
      const live: string[] = [];
      for (let step = 0; step < 8; step++) {
        const left = (await getPaymentSummary(deps, lender, { bookingId })).netPaid;
        if (live.length > 0 && rand(4) === 0) {
          await deps.provider.failRefund(live.splice(rand(live.length), 1)[0]!);
        } else if (left > 0) {
          const amount = rand(3) === 0 ? left : 1 + rand(left);
          if (rand(3) === 0) live.push((await deps.provider.dashboardRefund(intentId, amount)).id);
          else live.push((await refund(bookingId, chargeId, amount)).refundId);
        }
        await deliverWebhooks(deps);
        expect(await ledgerFeeKept(bookingId), `price ${price}, step ${step}`).toBe(await providerFeeKept(intentId));
      }
    }
  });

  it('refund and failure webhooks delivered twice change nothing the second time', async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_001);
    await refund(bookingId, chargeId, 3_333);
    const last = await refund(bookingId, chargeId, 6_668);
    await deps.provider.failRefund(last.refundId);
    const events = deps.provider.takeEvents();
    // The same events twice, the second time under new event ids so the per-event dedup does not hide anything.
    for (const round of [1, 2]) {
      for (const event of events) await handleProviderWebhook(deps, { ...event, id: `${event.id}_${round}` });
    }
    expect(await providerFeeKept(intentId)).toBe(667);
    expect(await ledgerFeeKept(bookingId)).toBe(667);
  });

  it('warns when the ledger already shows more fee returned than was taken, instead of hiding it', async () => {
    const { bookingId, chargeId, intentId } = await paidBooking(10_001);
    await refund(bookingId, chargeId, 3_333);
    // A refund recorded wrongly in the past: 333 + 668 = 1001 satang of fee returned on a charge whose fee was 1000.
    await deps.pool.query(`UPDATE ledger_entries SET platform_fee = platform_fee + 668 WHERE intent_id = $1 AND kind = 'REFUND'`, [intentId]);
    const warn = vi.spyOn(logger, 'warn');
    const read = vi.spyOn(deps.provider, 'refundFeeReturned').mockRejectedValue(new Error('provider unavailable'));
    try {
      await refund(bookingId, chargeId, 6_668);
      expect(warn).toHaveBeenCalledWith('ledger shows more platform fee returned than taken', expect.objectContaining({ intentId }));
    } finally {
      read.mockRestore();
      warn.mockRestore();
    }
  });

  it('a refund that already failed at the provider when its first webhook arrives nets to zero fee returned', async () => {
    const { bookingId, intentId } = await paidBooking(10_001);
    deps.provider.takeEvents();
    const r = await deps.provider.createRefund({ intentId, amount: 10_001, metadata: { lendlotRequestedBy: lender.userId } });
    await deps.provider.failRefund(r.id); // the stale "succeeded" event is delivered after the refund failed
    await deliverWebhooks(deps);
    expect(await providerFeeKept(intentId)).toBe(1_000);
    expect(await ledgerFeeKept(bookingId)).toBe(1_000);
  });

  it('warns when the provider reports a fee outside what is left to return, and still records its figure', async () => {
    const { bookingId, intentId } = await paidBooking(10_001);
    deps.provider.takeEvents();
    const warn = vi.spyOn(logger, 'warn');
    const read = vi.spyOn(deps.provider, 'refundFeeReturned').mockResolvedValue(1_001);
    try {
      await deps.provider.createRefund({ intentId, amount: 10_001, metadata: { lendlotRequestedBy: lender.userId } });
      await deliverWebhooks(deps);
      expect(warn).toHaveBeenCalledWith('provider reports a refund fee outside what is left to return', expect.objectContaining({ intentId, providerFee: 1_001 }));
    } finally {
      read.mockRestore();
      warn.mockRestore();
    }
    // Preserve the provider discrepancy for reconciliation until a correcting ledger entry is posted.
    expect(await ledgerFeeKept(bookingId)).toBe(-1);
  });

  it('a refund webhook answers 500 and records nothing while the provider fee cannot be read, then records it right on redelivery', async () => {
    const { bookingId, intentId } = await paidBooking(10_001);
    deps.provider.takeEvents();
    await deps.provider.dashboardRefund(intentId, 3_333);
    const events = deps.provider.takeEvents();
    const read = vi.spyOn(deps.provider, 'refundFeeReturned').mockRejectedValue(new Error('provider unavailable'));
    try {
      for (const event of events) expect((await handleProviderWebhook(deps, event)).status).toBe(500);
    } finally {
      read.mockRestore();
    }
    expect((await getPaymentSummary(deps, lender, { bookingId })).refunded).toBe(0);
    for (const event of events) expect((await handleProviderWebhook(deps, event)).status).toBe(200);
    expect(await ledgerFeeKept(bookingId)).toBe(await providerFeeKept(intentId));
  });
});
