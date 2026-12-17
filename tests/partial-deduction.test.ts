import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPaymentSummary, settleBooking } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import { chargeDamage, createTestEnv, deliverWebhooks, lender, renter, returnedBooking, runScheduledJobs, runWorkers, type TestDeps } from '../src/dev/scenario';
import { ledgerOf } from '../src/modules/payment/ledger.repository';
import { syncRefundsBeforeRefund } from '../src/modules/payment/refund-guard';

// BE-3: after a partial capture the provider (with our account configuration) sends its own Refund object for the
// uncaptured part of the hold, 71 s later and without our metadata. It must not count as money refunded.

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const outsideRefunds = async (bookingId: string) =>
  (await deps.pool.query('SELECT amount FROM outside_refunds WHERE booking_id = $1', [bookingId])).rows.map((r) => r.amount);

async function deductedBooking() {
  const booking = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
  await chargeDamage(deps, booking.bookingId, 30_000);
  const s = await settleBooking(deps, lender, { bookingId: booking.bookingId });
  expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
  return booking;
}

async function expectDeducted(bookingId: string) {
  const summary = await getPaymentSummary(deps, renter, { bookingId });
  expect(summary.message).toBe('The lender deducted ฿300.00 from your deposit. ฿700.00 was released to your card.');
  expect([summary.chargesTotal, summary.paid, summary.refunded, summary.netPaid, summary.balanceDue]).toEqual([55_000, 55_000, 0, 55_000, 0]);
  expect(summary.deposit).toEqual({ placed: 100_000, captured: 30_000, released: 70_000, held: 0 });
  expect(summary.settlement).toMatchObject({ status: 'COMPLETED', balanceDue: 0 });
  expect((await getPaymentSummary(deps, lender, { bookingId })).platformFee).toBe(2_500 + 3_000);
  expect(await outsideRefunds(bookingId)).toEqual([]);
}

describe('the ticket: ฿300 deducted from a ฿1,000 deposit', () => {
  it('the provider remainder refund arriving later is not extra damage, nor an outside refund', async () => {
    const { bookingId, deposit } = await deductedBooking();
    deps.clock.tick(71_000);
    const delivered = await deliverWebhooks(deps);
    expect(delivered.map((d) => d.status).every((s) => s === 200)).toBe(true);
    expect(delivered.map((d) => d.event.type)).toContain('refund.created');
    await runWorkers(deps);
    await runScheduledJobs(deps);

    await expectDeducted(bookingId);
    const kinds = (await ledgerOf(deps.pool, bookingId)).filter((e) => e.intentId === deposit!.intentId).map((e) => [e.kind, e.amount]);
    expect(kinds).toEqual(expect.arrayContaining([['HOLD_CAPTURED', 30_000], ['HOLD_RELEASED', 70_000], ['HOLD_REMAINDER_REFUND', 70_000]]));
    expect(kinds.some(([k]) => k === 'REFUND')).toBe(false);
    expect([...deps.provider.intents.values()].filter((pi) => pi.metadata.purpose === 'BALANCE')).toEqual([]);
  });

  it('works with webhooks newest first and delivered twice', async () => {
    const { bookingId } = await deductedBooking();
    const events = deps.provider.takeEvents();
    for (const event of [...events].reverse()) await handleProviderWebhook(deps, event);
    for (const event of events) await handleProviderWebhook(deps, event);
    await runScheduledJobs(deps);
    await expectDeducted(bookingId);
  });
});

describe('settlement identifies the remainder itself', () => {
  it('records the remainder right after the capture, before any webhook arrives', async () => {
    const { bookingId, deposit } = await deductedBooking();
    const remainders = (await ledgerOf(deps.pool, bookingId)).filter((e) => e.kind === 'HOLD_REMAINDER_REFUND');
    expect(remainders.map((e) => [e.intentId, e.amount])).toEqual([[deposit!.intentId, 70_000]]);
    deps.clock.tick(71_000);
    await deliverWebhooks(deps);
    await expectDeducted(bookingId);
  });

  it('a settlement whose remainder lookup fails still completes; the webhook classifies it later', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const original = deps.provider.listRefunds.bind(deps.provider);
    deps.provider.listRefunds = async () => {
      throw new Error('provider timeout');
    };
    try {
      const s = await settleBooking(deps, lender, { bookingId });
      expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
    } finally {
      deps.provider.listRefunds = original;
    }
    deps.clock.tick(71_000);
    await deliverWebhooks(deps);
    await expectDeducted(bookingId);
  });

  it('the fallback compares the refund creation time, not when its webhook arrives, so a webhook an hour late still works', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const original = deps.provider.listRefunds.bind(deps.provider);
    deps.provider.listRefunds = async () => {
      throw new Error('provider timeout');
    };
    try {
      await settleBooking(deps, lender, { bookingId });
    } finally {
      deps.provider.listRefunds = original;
    }
    deps.clock.tick(3_600_000);
    await deliverWebhooks(deps);
    await expectDeducted(bookingId);
  });

  it('a deposit captured in full, or released in full, has no remainder', async () => {
    const full = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 30_000 });
    await chargeDamage(deps, full.bookingId, 30_000);
    await settleBooking(deps, lender, { bookingId: full.bookingId });
    const none = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 30_000 });
    await settleBooking(deps, lender, { bookingId: none.bookingId });
    await deliverWebhooks(deps);
    for (const b of [full, none]) {
      expect((await ledgerOf(deps.pool, b.bookingId)).map((e) => e.kind)).not.toContain('HOLD_REMAINDER_REFUND');
      expect(await outsideRefunds(b.bookingId)).toEqual([]);
    }
  });

  it('when the webhook has to guess and a dashboard refund could look the same, ops is told', async () => {
    // deposit 600, damage 300: captured == released, so a ฿300 dashboard refund would match the remainder rule
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 60_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const original = deps.provider.listRefunds.bind(deps.provider);
    deps.provider.listRefunds = async () => {
      throw new Error('provider timeout');
    };
    try {
      await settleBooking(deps, lender, { bookingId });
    } finally {
      deps.provider.listRefunds = original;
    }
    deps.clock.tick(71_000);
    await deliverWebhooks(deps);
    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.netPaid, summary.balanceDue]).toEqual([55_000, 0]);
    expect(await outsideRefunds(bookingId)).toEqual([30_000]);
  });

  it('keeps a dashboard refund when it beats an equal-sized release webhook after a lookup failure', async () => {
    const { bookingId, deposit } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 60_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const original = deps.provider.listRefunds;
    deps.provider.listRefunds = async () => { throw new Error('timeout'); };
    try {
      await settleBooking(deps, lender, { bookingId });
    } finally {
      deps.provider.listRefunds = original;
    }
    const real = await deps.provider.dashboardRefund(deposit!.intentId, 30_000);
    await deliverWebhooks(deps, { order: 'reverse' });
    const entries = await ledgerOf(deps.pool, bookingId);
    expect(entries.filter((e) => e.kind === 'REFUND').map((e) => e.objectId)).toEqual([real.id]);
    expect(entries.filter((e) => e.kind === 'HOLD_REMAINDER_REFUND')).toHaveLength(1);
    const money = await syncRefundsBeforeRefund(deps, { bookingId, intentId: deposit!.intentId });
    expect(money.charges.find((c) => c.intentId === deposit!.intentId)?.refundable).toBe(0);
  });

  it('retries an equal-sized release when both the capture and webhook fee lookups fail', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 60_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const fee = vi.spyOn(deps.provider, 'refundFeeReturned').mockRejectedValue(new Error('timeout'));
    try {
      await settleBooking(deps, lender, { bookingId });
      const event = deps.provider.takeEvents().find((e) => e.data.object.object === 'refund')!;
      expect((await handleProviderWebhook(deps, event)).status).toBe(500);
      expect((await ledgerOf(deps.pool, bookingId)).some((e) => e.kind === 'REFUND')).toBe(false);
      fee.mockRestore();
      expect((await handleProviderWebhook(deps, event)).status).toBe(200);
      expect((await ledgerOf(deps.pool, bookingId)).filter((e) => e.kind === 'HOLD_REMAINDER_REFUND')).toHaveLength(1);
    } finally {
      fee.mockRestore();
    }
  });

  it('when settlement identified it, the same ambiguous case raises no alert', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, shippingFee: 5_000, deposit: 60_000 });
    await chargeDamage(deps, bookingId, 30_000);
    await settleBooking(deps, lender, { bookingId });
    deps.clock.tick(71_000);
    await deliverWebhooks(deps);
    expect(await outsideRefunds(bookingId)).toEqual([]);
    expect((await getPaymentSummary(deps, renter, { bookingId })).balanceDue).toBe(0);
  });
});

describe('other refunds on a partly captured deposit', () => {
  it('the check before a refund of ours does not take the remainder for a refund the ledger is missing', async () => {
    const { bookingId, deposit } = await deductedBooking();
    deps.provider.takeEvents(); // the remainder's webhook has not arrived yet
    const money = await syncRefundsBeforeRefund(deps, { bookingId, intentId: deposit!.intentId });
    expect(money.charges.find((c) => c.intentId === deposit!.intentId)).toMatchObject({ captured: 30_000, refunded: 0, refundable: 30_000 });
    expect(await outsideRefunds(bookingId)).toEqual([]);
    await deliverWebhooks(deps); // the webhook arriving afterwards changes nothing
    await expectDeducted(bookingId);
  });

  it('a remainder that arrives pending and then succeeded is recorded once', async () => {
    const { bookingId, deposit } = await deductedBooking();
    deps.provider.takeEvents();
    const rest = [...deps.provider.refunds.values()].find((r) => r.paymentIntentId === deposit!.intentId)!;
    const pending = deps.provider.emitWebhook('refund.created', { ...rest, status: 'pending' }, { created: rest.created });
    const succeeded = deps.provider.emitWebhook('refund.updated', rest, { created: rest.created + 5 });
    expect((await handleProviderWebhook(deps, pending)).status).toBe(200);
    expect((await handleProviderWebhook(deps, succeeded)).status).toBe(200);
    await runScheduledJobs(deps);
    await expectDeducted(bookingId);
    expect((await ledgerOf(deps.pool, bookingId)).filter((e) => e.kind === 'HOLD_REMAINDER_REFUND')).toHaveLength(1);
  });

  it('a remainder settlement recorded stays a remainder when its webhook falls outside the time window', async () => {
    // e.g. the capture was recorded late after a crash and retry: the webhook must not re-decide it as a REFUND
    const { bookingId, deposit } = await deductedBooking();
    deps.provider.takeEvents();
    const rest = [...deps.provider.refunds.values()].find((r) => r.paymentIntentId === deposit!.intentId)!;
    const late = deps.provider.emitWebhook('refund.created', { ...rest, created: rest.created + 600 }, { created: rest.created + 600 });
    expect((await handleProviderWebhook(deps, late)).status).toBe(200);
    await runScheduledJobs(deps);
    await expectDeducted(bookingId);
    expect((await ledgerOf(deps.pool, bookingId)).map((e) => e.kind)).not.toContain('REFUND');
  });

  it('a recorded remainder that the provider later reports failed changes nothing', async () => {
    const { bookingId, deposit } = await deductedBooking();
    deps.clock.tick(71_000);
    await deliverWebhooks(deps);
    const rest = [...deps.provider.refunds.values()].find((r) => r.paymentIntentId === deposit!.intentId)!;
    const failed = deps.provider.emitWebhook('refund.updated', { ...rest, status: 'failed' });
    expect((await handleProviderWebhook(deps, failed)).status).toBe(200);
    await runScheduledJobs(deps);
    await expectDeducted(bookingId);
    const kinds = (await ledgerOf(deps.pool, bookingId)).map((e) => e.kind);
    expect(kinds.filter((k) => k === 'HOLD_REMAINDER_REFUND')).toHaveLength(1);
    expect(kinds).not.toContain('REFUND_REVERSED');
  });

  it('a dashboard refund on the captured part is still an outside refund', async () => {
    const { bookingId, deposit } = await deductedBooking();
    await deliverWebhooks(deps);
    deps.clock.tick(3_600_000);
    await deps.provider.dashboardRefund(deposit!.intentId, 30_000);
    await deliverWebhooks(deps);
    expect(await outsideRefunds(bookingId)).toEqual([30_000]);
    expect((await getPaymentSummary(deps, lender, { bookingId })).refunded).toBe(30_000);
  });
});
