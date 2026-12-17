import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { logger } from '../src/infra/logger';
import { logActivity } from '../src/api/bookings';
import { getPaymentSummary, settleBooking, startPayment } from '../src/api/payments';
import { handleProviderWebhook } from '../src/api/webhooks';
import type { ProviderEvent } from '../src/infra/provider/types';
import { syncPendingDeposits } from '../src/modules/payment/deposit-sync';
import {
  acceptedBooking,
  chargeDamage,
  createTestEnv,
  deliverWebhooks,
  lender,
  payRent,
  renter,
  runWorkers,
  runScheduledJobs,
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

describe('deposits already stuck before the fix', () => {
  /** Puts the projection where the old rule left it: processing, at the same second as the hold. */
  async function stuckInProcessing() {
    const { bookingId, intentId, events } = await depositCheckedOut();
    for (const e of [...events].reverse()) await handleProviderWebhook(deps, e);
    await deps.pool.query(`UPDATE payment_charges SET status = 'processing' WHERE intent_id = $1`, [intentId]);
    expect(await depositLabel(bookingId)).toBe('Payment processing');
    return { bookingId, intentId };
  }

  it('settlement asks the provider and captures the damage from the hold', async () => {
    const { bookingId } = await stuckInProcessing();
    const s = await returnAndSettleWithDamage(bookingId, 30_000);
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 30_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
    // Checked before the provider's remainder refund is delivered; that one is BE-3's.
    expect((await getPaymentSummary(deps, renter, { bookingId })).message).toBe(
      'The lender deducted ฿300.00 from your deposit. ฿700.00 was released to your card.',
    );
  });

  it('cancelling the booking releases the hold', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    await logActivity(deps, lender, { bookingId, type: 'cancel', note: 'item broke before pickup' });
    await runWorkers(deps);
    expect(deps.provider.intents.get(intentId)?.status).toBe('canceled');
    expect(await depositLabel(bookingId)).toBe('Cancelled');
  });

  it('settlement refuses to run when the provider cannot be asked, and works on retry', async () => {
    const { bookingId } = await stuckInProcessing();
    // Settling on the stale projection is the BE-1 bug itself (renter billed, hold left on the card): fail instead.
    const spy = vi.spyOn(deps.provider, 'retrievePaymentIntent').mockRejectedValueOnce(new Error('provider timeout'));
    try {
      await expect(returnAndSettleWithDamage(bookingId, 30_000)).rejects.toThrow('provider timeout');
    } finally {
      spy.mockRestore();
    }
    const s = await settleBooking(deps, lender, { bookingId });
    expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 30_000]]);
    expect([s.status, s.outcome?.balanceDue]).toEqual(['COMPLETED', 0]);
  });

  it("the provider's answer wins even in the same second as the stuck status", async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    // The card was declined after all: the provider now says requires_payment_method (a lower rank than processing).
    deps.provider.intents.get(intentId)!.status = 'requires_payment_method';
    await deps.pool.query(`UPDATE payment_charges SET status_at = $2 WHERE intent_id = $1`, [intentId, deps.clock.seconds()]);
    const charges = await syncPendingDeposits(deps, bookingId);
    expect(charges.find((c) => c.intentId === intentId)?.status).toBe('requires_payment_method');
  });

  it('logs a same-second decline and rechecks a replayed processing event before settlement', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    const pi = deps.provider.intents.get(intentId)!;
    pi.status = 'requires_payment_method';
    const created = deps.clock.seconds();
    await deps.pool.query('UPDATE payment_charges SET status_at = $2 WHERE intent_id = $1', [intentId, created]);
    const log = vi.spyOn(logger, 'info');
    try {
      await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.payment_failed', pi, { created }));
      expect(log).toHaveBeenCalledWith('ignored same-second payment status regression', expect.objectContaining({ from: 'processing', to: pi.status }));
    } finally {
      log.mockRestore();
    }
    await syncPendingDeposits(deps, bookingId);
    await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.processing', { ...pi, status: 'processing' }, { created }));
    expect(await depositLabel(bookingId)).toBe('Payment processing');
    await syncPendingDeposits(deps, bookingId);
    expect(await depositLabel(bookingId)).toBe('Waiting for payment');
  });

  it('repairs a same-second decline on the hourly run without another webhook or settlement', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    const { intentId } = await startPayment(deps, renter, { bookingId, purpose: 'DEPOSIT', requestId: randomUUID() });
    const pi = await deps.provider.retrievePaymentIntent(intentId);
    await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.processing', { ...pi, status: 'processing' }));
    await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.payment_failed', pi));
    await runScheduledJobs(deps);
    expect(await depositLabel(bookingId)).toBe('Payment processing');
    deps.clock.tick(300_000);
    await runScheduledJobs(deps);
    expect(await depositLabel(bookingId)).toBe('Waiting for payment');
  });

  it('continues past an unavailable intent and retries it on the next run', async () => {
    const first = await stuckInProcessing();
    const second = await stuckInProcessing();
    deps.clock.tick(300_000);
    const read = deps.provider.retrievePaymentIntent.bind(deps.provider);
    const spy = vi.spyOn(deps.provider, 'retrievePaymentIntent').mockImplementation(async (id) => {
      if (id === first.intentId) throw new Error('timeout');
      return read(id);
    });
    try {
      expect((await runScheduledJobs(deps)).errors).toBe(1);
      expect(await depositLabel(first.bookingId)).toBe('Payment processing');
      expect(await depositLabel(second.bookingId)).toBe('Deposit held');
    } finally {
      spy.mockRestore();
    }
    await runScheduledJobs(deps);
    expect(await depositLabel(first.bookingId)).toBe('Deposit held');
  });

  it('records newly discovered holds at observation time while keeping provider time for ordering', async () => {
    const { bookingId, intentId } = await depositCheckedOut();
    const created = deps.provider.intents.get(intentId)!.created;
    deps.clock.tick(60_000);
    const charges = await syncPendingDeposits(deps, bookingId);
    expect(charges.find((charge) => charge.intentId === intentId)?.statusAt).toBe(created);
    const { rows } = await deps.pool.query("SELECT occurred_at FROM ledger_entries WHERE intent_id = $1 AND kind = 'HOLD_PLACED'", [intentId]);
    expect(rows).toEqual([{ occurred_at: deps.clock.now() }]);
  });

  it('a provider read does not stamp our clock as provider time, so a later webhook still applies', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    const stuckAt = Number((await deps.pool.query('SELECT status_at FROM payment_charges WHERE intent_id = $1', [intentId])).rows[0].status_at);
    // Our projection says waiting for payment; the provider says processing when we read it, and our clock runs 5 s
    // ahead of the provider's.
    await deps.pool.query(`UPDATE payment_charges SET status = 'requires_payment_method' WHERE intent_id = $1`, [intentId]);
    deps.provider.intents.get(intentId)!.status = 'processing';
    deps.clock.tick(5_000);
    await syncPendingDeposits(deps, bookingId);
    expect(await depositLabel(bookingId)).toBe('Payment processing');
    // The provider's requires_capture event is stamped by its own clock, 2 s after the stuck status, before our read time.
    const pi = { ...deps.provider.intents.get(intentId)!, status: 'requires_capture' };
    const res = await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.amount_capturable_updated', pi, { created: stuckAt + 2 }));
    expect(res.status).toBe(200);
    expect(await depositLabel(bookingId)).toBe('Deposit held');
  });

  it('cancel waits for the provider when it cannot be asked, and releases the hold on redelivery', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    const spy = vi.spyOn(deps.provider, 'retrievePaymentIntent').mockRejectedValueOnce(new Error('provider timeout'));
    try {
      await logActivity(deps, lender, { bookingId, type: 'cancel', note: 'item broke before pickup' });
      await runWorkers(deps);
    } finally {
      spy.mockRestore();
    }
    expect(deps.provider.intents.get(intentId)?.status).toBe('canceled');
    expect(await depositLabel(bookingId)).toBe('Cancelled');
  });

  it('a webhook applied while we wait for the provider read is not overwritten by the older read', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    const stuckAt = Number((await deps.pool.query('SELECT status_at FROM payment_charges WHERE intent_id = $1', [intentId])).rows[0].status_at);
    deps.provider.intents.get(intentId)!.status = 'processing';
    const real = deps.provider.retrievePaymentIntent.bind(deps.provider);
    const spy = vi.spyOn(deps.provider, 'retrievePaymentIntent').mockImplementationOnce(async (id) => {
      const snapshot = await real(id); // the provider still says processing
      const held = { ...snapshot, status: 'requires_capture' };
      await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.amount_capturable_updated', held, { created: stuckAt }));
      return snapshot;
    });
    try {
      await syncPendingDeposits(deps, bookingId);
    } finally {
      spy.mockRestore();
    }
    expect(await depositLabel(bookingId)).toBe('Deposit held');
  });

  it('a deposit with no webhook yet: the provider read does not stamp our clock either', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    await deps.pool.query(`UPDATE payment_charges SET status = 'requires_payment_method', status_at = NULL WHERE intent_id = $1`, [intentId]);
    const createdAt = deps.provider.intents.get(intentId)!.created;
    deps.provider.intents.get(intentId)!.status = 'processing';
    deps.clock.tick(5_000); // our clock runs ahead of the provider's
    await syncPendingDeposits(deps, bookingId);
    expect(await depositLabel(bookingId)).toBe('Payment processing');
    const pi = { ...deps.provider.intents.get(intentId)!, status: 'requires_capture' };
    await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.amount_capturable_updated', pi, { created: createdAt + 2 }));
    expect(await depositLabel(bookingId)).toBe('Deposit held');
  });

  it('when a webhook lands during the read and the read is dropped, the provider is read again', async () => {
    const { bookingId, intentId } = await stuckInProcessing();
    const stuckAt = Number((await deps.pool.query('SELECT status_at FROM payment_charges WHERE intent_id = $1', [intentId])).rows[0].status_at);
    const real = deps.provider.retrievePaymentIntent.bind(deps.provider);
    // The provider says requires_capture; meanwhile a stale requires_action event of a later second lands.
    const spy = vi.spyOn(deps.provider, 'retrievePaymentIntent').mockImplementationOnce(async (id) => {
      const snapshot = await real(id);
      const stale = { ...snapshot, status: 'requires_action' };
      await handleProviderWebhook(deps, deps.provider.emitWebhook('payment_intent.requires_action', stale, { created: stuckAt + 1 }));
      return snapshot;
    });
    try {
      await syncPendingDeposits(deps, bookingId);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    expect(await depositLabel(bookingId)).toBe('Deposit held');
  });
});

