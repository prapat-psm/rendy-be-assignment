import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addBillEntry, getBill } from '../src/api/bill';
import { getBooking } from '../src/api/bookings';
import { getPaymentSummary, settleBooking } from '../src/api/payments';
import { drainOutbox } from '../src/app/workers';
import { chargeDamage, createTestEnv, deliverWebhooks, lender, renter, returnedBooking, runScheduledJobs, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));
const lower = (bookingId: string, amount: number) => addBillEntry(deps, lender, { bookingId, kind: 'ADJUSTMENT', amount: -amount, note: 'lowered after a second look' });
const terms = { pricePerDay: 20_000, shippingFee: 5_000, deposit: 100_000 };

/** Everything the deployed app does on its own: webhooks, the bus, and the hourly jobs. */
async function settleDown(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await deliverWebhooks(deps);
    await runWorkers(deps);
  }
  await runScheduledJobs(deps);
  await deliverWebhooks(deps);
  await runWorkers(deps);
}

/** No bill entry is lost: the renter ends up paying exactly the bill, and the settlement says so. */
async function expectBillCollected(bookingId: string): Promise<void> {
  const bill = await getBill(deps, lender, { bookingId });
  const summary = await getPaymentSummary(deps, renter, { bookingId });
  expect(summary.chargesTotal).toBe(bill.chargesTotal);
  expect(summary.netPaid + summary.balanceDue).toBe(bill.chargesTotal);
  expect(summary.settlement?.status).toBe(summary.balanceDue > 0 ? 'COMPLETED_BALANCE_DUE' : 'COMPLETED');
}

describe('a bill entry added while the booking is being settled', () => {
  it('marks a failed final refund FAILED immediately and retries without refunding twice', async () => {
    const { bookingId, rent } = await returnedBooking(deps, terms);
    const release = deps.provider.hold('cancelPaymentIntent');
    const refund = vi.spyOn(deps.provider, 'createRefund').mockRejectedValueOnce(new Error('refund unavailable'));
    const settling = settleBooking(deps, lender, { bookingId });
    try {
      await release.arrived;
      await lower(bookingId, 5_000);
      release();
      await expect(settling).rejects.toThrow('refund unavailable');
    } finally {
      release();
      refund.mockRestore();
    }
    const { rows } = await deps.pool.query('SELECT status FROM settlements WHERE booking_id = $1', [bookingId]);
    expect(rows).toEqual([{ status: 'FAILED' }]);
    await settleBooking(deps, lender, { bookingId });
    await settleDown();
    expect((await deps.provider.listRefunds(rent.intentId)).map((r) => r.amount)).toEqual([5_000]);
    await expectBillCollected(bookingId);
  });

  it('is refused with CONFLICT when the settlement has already read the bill (the production case)', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    // The lender taps Settle, then adds ฿200 damage while payment is still talking to the provider.
    const release = deps.provider.cancelPaymentIntent.bind(deps.provider);
    let lateEntry: Promise<string> | undefined;
    deps.provider.cancelPaymentIntent = async (input) => {
      lateEntry ??= code(chargeDamage(deps, bookingId, 20_000));
      await lateEntry;
      return release(input);
    };
    try {
      await settleBooking(deps, lender, { bookingId });
    } finally {
      deps.provider.cancelPaymentIntent = release;
    }
    expect(await lateEntry).toBe('CONFLICT');
    expect((await getBill(deps, lender, { bookingId })).byKind.DAMAGE).toBe(0);

    await settleDown();
    await expectBillCollected(bookingId);
    expect((await getBooking(deps, lender, { bookingId })).phase).toBe('settled');
  });

  it('is collected when its transaction commits first, even if it was still open when Settle was tapped', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    // An entry's transaction holds the booking row and has not committed yet.
    const entryTx = await deps.pool.connect();
    try {
      await entryTx.query('BEGIN');
      await entryTx.query('SELECT 1 FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
      await entryTx.query(
        `INSERT INTO bill_entries (booking_id, kind, amount, note, created_by, created_at) VALUES ($1, 'DAMAGE', 20000, 'in flight', $2, now())`,
        [bookingId, lender.userId],
      );
      const settling = settleBooking(deps, lender, { bookingId });
      await new Promise((r) => setTimeout(r, 100));
      await entryTx.query('COMMIT');
      const s = await settling;
      expect(s.plan.chargesTotal).toBe(45_000);
      expect(s.plan.steps.map((x) => [x.type, x.amount])).toEqual([['CAPTURE_HOLD', 20_000]]);
    } finally {
      entryTx.release();
    }
    await settleDown();
    await expectBillCollected(bookingId);
  });

  it('races Settle and Add damage many times: every entry is either refused or collected', async () => {
    for (let i = 0; i < 20; i += 1) {
      const { bookingId } = await returnedBooking(deps, terms);
      const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)));
      const [, added] = await Promise.all([
        jitter().then(() => settleBooking(deps, lender, { bookingId })),
        jitter().then(() => code(chargeDamage(deps, bookingId, 20_000))),
      ]);
      const round = `round ${i}, booking ${bookingId}, add damage returned ${added}`;
      expect(['ok', 'CONFLICT'], round).toContain(added);
      expect((await getBill(deps, lender, { bookingId })).byKind.DAMAGE, round).toBe(added === 'ok' ? 20_000 : 0);
      await settleDown();
      await expectBillCollected(bookingId);
    }
  });
});

// The damage takes the whole deposit: a partial capture would also exercise BE-3 (the provider's refund object for the
// released part of a capture), which is not what these tests are about.
async function settledWithDamage(): Promise<string> {
  const { bookingId } = await returnedBooking(deps, { ...terms, deposit: 30_000 });
  await chargeDamage(deps, bookingId, 30_000);
  await settleBooking(deps, lender, { bookingId });
  await settleDown();
  expect((await getBooking(deps, lender, { bookingId })).phase).toBe('settled');
  return bookingId;
}

describe('after the settlement the bill can go down, not up', () => {
  it('refuses a new charge with CONFLICT and leaves the bill alone', async () => {
    const bookingId = await settledWithDamage();
    expect(await code(chargeDamage(deps, bookingId, 5_000))).toBe('CONFLICT');
    expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'ADJUSTMENT', amount: 5_000 }))).toBe('CONFLICT');
    expect((await getBill(deps, lender, { bookingId })).chargesTotal).toBe(55_000);
  });

  it('refunds the renter the difference when the lender lowers a damage charge', async () => {
    const bookingId = await settledWithDamage();
    await lower(bookingId, 10_000);
    await runWorkers(deps);
    await deliverWebhooks(deps);

    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.chargesTotal, summary.refunded, summary.netPaid, summary.balanceDue]).toEqual([45_000, 10_000, 45_000, 0]);
    await expectBillCollected(bookingId);
  });

  it('refunds only the bill reduction after a partial capture, even with late release webhooks', async () => {
    const { bookingId, deposit } = await returnedBooking(deps, terms);
    await chargeDamage(deps, bookingId, 30_000);
    await settleBooking(deps, lender, { bookingId });
    await lower(bookingId, 10_000);
    await runWorkers(deps);
    await deliverWebhooks(deps, { order: 'reverse' });
    await settleDown();

    const summary = await getPaymentSummary(deps, lender, { bookingId });
    expect([summary.netPaid, summary.refunded, summary.balanceDue, summary.platformFee]).toEqual([45_000, 10_000, 0, 4_500]);
    const refunds = await deps.provider.listRefunds(deposit!.intentId);
    expect(refunds.map((r) => r.amount).sort((a, b) => a - b)).toEqual([10_000, 70_000]);
    await expectBillCollected(bookingId);
  });

  it('shrinks a balance due instead of refunding when the deposit did not cover the bill', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 50_000 });
    await chargeDamage(deps, bookingId, 80_000);
    await settleBooking(deps, lender, { bookingId });
    await settleDown();
    expect((await getPaymentSummary(deps, renter, { bookingId })).balanceDue).toBe(30_000);

    await lower(bookingId, 10_000);
    await runWorkers(deps);
    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.refunded, summary.balanceDue]).toEqual([0, 20_000]);
    await expectBillCollected(bookingId);
  });
});

describe('a lost or repeated bus message', () => {
  it('still refunds when the bus drops the bill message: the hourly job squares up', async () => {
    const bookingId = await settledWithDamage();
    await lower(bookingId, 10_000);
    await drainOutbox(deps);
    expect(deps.bus.dropPending((m) => m.topic === 'bill.entry_added' && m.key === bookingId)).toBeGreaterThan(0);
    await runWorkers(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(0);

    await runScheduledJobs(deps);
    await deliverWebhooks(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(10_000);
    await expectBillCollected(bookingId);
  });

  it('reports, but does not charge, an entry lost before this fix: back-billing is a decision for people', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    await settleBooking(deps, lender, { bookingId });
    await settleDown();
    // What production has today: a settlement written before BE-5 (no outcome.chargesTotal) and an entry that slipped
    // in after it read the bill.
    await deps.pool.query(`UPDATE settlements SET outcome = outcome - 'chargesTotal' WHERE booking_id = $1`, [bookingId]);
    await deps.pool.query(
      `INSERT INTO bill_entries (booking_id, kind, amount, note, created_by, created_at) VALUES ($1, 'DAMAGE', 20000, 'lost entry', $2, now())`,
      [bookingId, lender.userId],
    );
    const jobs = await runScheduledJobs(deps);
    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.settlement?.status, summary.balanceDue]).toEqual(['COMPLETED', 0]);
    expect(jobs.legacyBillsToReview).toContainEqual({ bookingId, pricedTotal: 25_000, chargesTotal: 45_000 });
  });

  it('counts a booking busy with another money operation as skipped, not as an error', async () => {
    const bookingId = await settledWithDamage();
    await lower(bookingId, 10_000);
    await drainOutbox(deps);
    deps.bus.dropPending((m) => m.key === bookingId);
    const other = await deps.pool.connect();
    try {
      await other.query('SELECT pg_advisory_lock(hashtext($1))', [`money:${bookingId}`]);
      const jobs = await runScheduledJobs(deps);
      expect(jobs.errors).toBe(0);
      expect(jobs.skipped).toBeGreaterThanOrEqual(1);
    } finally {
      await other.query('SELECT pg_advisory_unlock(hashtext($1))', [`money:${bookingId}`]);
      other.release();
    }
    await runScheduledJobs(deps);
    await deliverWebhooks(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(10_000);
  });

  it('refunds once when the message is delivered three times at the same moment', async () => {
    const bookingId = await settledWithDamage();
    await lower(bookingId, 10_000);
    await drainOutbox(deps);
    deps.bus.redeliver((m) => m.topic === 'bill.entry_added' && m.key === bookingId);
    deps.bus.redeliver((m) => m.topic === 'bill.entry_added' && m.key === bookingId);
    await deps.bus.deliver(deps, { concurrency: 8 });
    await runWorkers(deps);
    await deliverWebhooks(deps);

    const refunds = await deps.pool.query(`SELECT amount FROM ledger_entries WHERE booking_id = $1 AND kind = 'REFUND'`, [bookingId]);
    expect(refunds.rows.map((r) => r.amount)).toEqual([10_000]);
    await expectBillCollected(bookingId);
  });
});

describe('a bill lowered while money is moving', () => {
  it('is redelivered and refunded when the booking was busy with another money operation', async () => {
    const bookingId = await settledWithDamage();
    await lower(bookingId, 10_000);
    await drainOutbox(deps);
    // Another money operation holds the booking while the message arrives.
    const other = await deps.pool.connect();
    try {
      await other.query('SELECT pg_advisory_lock(hashtext($1))', [`money:${bookingId}`]);
      await deps.bus.deliver(deps);
    } finally {
      await other.query('SELECT pg_advisory_unlock(hashtext($1))', [`money:${bookingId}`]);
      other.release();
    }
    // No hourly job: the bus delivers the message again and it is handled then.
    await runWorkers(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(10_000);
  });

  it('is refunded by the settlement itself when lowered while payment calls the provider', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    const release = deps.provider.cancelPaymentIntent.bind(deps.provider);
    let lowered: Promise<string> | undefined;
    deps.provider.cancelPaymentIntent = async (input) => {
      lowered ??= code(lower(bookingId, 5_000));
      await lowered;
      return release(input);
    };
    let s;
    try {
      s = await settleBooking(deps, lender, { bookingId });
    } finally {
      deps.provider.cancelPaymentIntent = release;
    }
    expect(await lowered).toBe('ok');
    // Before any bus message or hourly job: the settlement closed on the bill as it was when it finished.
    expect([s.plan.chargesTotal, s.outcome?.chargesTotal]).toEqual([25_000, 20_000]);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(5_000);
  });
});

describe('review follow-ups', () => {
  it('leaves the bill open when the settlement cannot be recorded', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    // The settlement row cannot be written for this booking (a database error, a crash between steps).
    await deps.pool.query(`CREATE OR REPLACE FUNCTION refuse_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.booking_id = '${bookingId}' THEN RAISE EXCEPTION 'settlement write failed'; END IF; RETURN NEW; END $$`);
    await deps.pool.query('CREATE TRIGGER refuse_settlement BEFORE INSERT ON settlements FOR EACH ROW EXECUTE FUNCTION refuse_settlement()');
    try {
      expect(await code(settleBooking(deps, lender, { bookingId }))).toContain('settlement write failed');
    } finally {
      await deps.pool.query('DROP TRIGGER refuse_settlement ON settlements');
    }
    // No settlement exists, so the lender can still add damage, and the next Settle collects it.
    expect(await code(chargeDamage(deps, bookingId, 20_000))).toBe('ok');
    const s = await settleBooking(deps, lender, { bookingId });
    expect(s.plan.chargesTotal).toBe(45_000);
    const { rows } = await deps.pool.query('SELECT settlement_id FROM bill_closures WHERE booking_id = $1', [bookingId]);
    expect(rows.map((r) => r.settlement_id)).toEqual([s.id]);
  });

  it('refunds a bill lowered while the settlement is still finishing, without waiting for the hourly job', async () => {
    const bookingId = await settledWithDamage();
    // The moment between the settlement's last read of the bill and its outcome being written: the settlement is
    // EXECUTING and holds the money lock.
    const settling = await deps.pool.connect();
    try {
      await settling.query('SELECT pg_advisory_lock(hashtext($1))', [`money:${bookingId}`]);
      await deps.pool.query(`UPDATE settlements SET status = 'EXECUTING' WHERE booking_id = $1`, [bookingId]);
      await lower(bookingId, 10_000);
      await drainOutbox(deps);
      expect((await deps.bus.deliver(deps)).failed).toBeGreaterThan(0);
      await deps.pool.query(`UPDATE settlements SET status = 'COMPLETED' WHERE booking_id = $1`, [bookingId]);
    } finally {
      await settling.query('SELECT pg_advisory_unlock(hashtext($1))', [`money:${bookingId}`]);
      settling.release();
    }
    // The message was not acknowledged while the settlement was running; the bus delivers it again.
    await runWorkers(deps);
    expect((await getPaymentSummary(deps, renter, { bookingId })).refunded).toBe(10_000);
  });

  it('acknowledges a bill change on a settlement left EXECUTING by a crash, instead of retrying forever', async () => {
    const bookingId = await settledWithDamage();
    // The process died during the provider calls: EXECUTING, and nobody holds the money lock.
    await deps.pool.query(`UPDATE settlements SET status = 'EXECUTING' WHERE booking_id = $1`, [bookingId]);
    await lower(bookingId, 10_000);
    await drainOutbox(deps);
    expect(await deps.bus.deliver(deps)).toEqual({ delivered: expect.any(Number), failed: 0 });
    expect(deps.bus.pending()).toBe(0);
  });

  it('never bills a pre-BE-5 lost entry as a side effect of another reconcile, and keeps it in review', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    await settleBooking(deps, lender, { bookingId });
    await settleDown();
    await deps.pool.query(`UPDATE settlements SET outcome = outcome - 'chargesTotal' WHERE booking_id = $1`, [bookingId]);
    await deps.pool.query(
      `INSERT INTO bill_entries (booking_id, kind, amount, note, created_by, created_at) VALUES ($1, 'DAMAGE', 20000, 'lost entry', $2, now())`,
      [bookingId, lender.userId],
    );
    // Something else squares this settlement up: the lender lowers the bill a little.
    await lower(bookingId, 1_000);
    await runWorkers(deps);
    await deliverWebhooks(deps);
    await runScheduledJobs(deps);

    const summary = await getPaymentSummary(deps, renter, { bookingId });
    expect([summary.settlement?.status, summary.balanceDue]).toEqual(['COMPLETED', 0]);
    expect((await runScheduledJobs(deps)).legacyBillsToReview).toContainEqual({ bookingId, pricedTotal: 25_000, chargesTotal: 44_000 });
  });

  it('migration 006 closes the bill only for settlements that finished, so a FAILED one can still be fixed and settled again', async () => {
    const done = await settledWithDamage();
    const { bookingId: failed } = await returnedBooking(deps, terms);
    // A settlement that failed before this migration, and neither has a closure yet (as on the day of the deploy).
    await deps.pool.query(
      `INSERT INTO settlements (id, booking_id, status, plan, outcome, created_by, created_at) VALUES ('stl_failed_${failed}', $1, 'FAILED', $2, $3, $4, now())`,
      [failed, JSON.stringify({ chargesTotal: 25_000, netPaid: 25_000, owed: 0, steps: [], balanceDue: 0 }), JSON.stringify({ error: 'provider down' }), lender.userId],
    );
    await deps.pool.query('DELETE FROM bill_closures WHERE booking_id = ANY($1)', [[done, failed]]);
    const sql = readFileSync(new URL('../migrations/006_bill_closures.sql', import.meta.url), 'utf8');
    const backfill = sql.slice(sql.indexOf('INSERT INTO bill_closures'));
    await deps.pool.query(backfill.slice(0, backfill.indexOf(';') + 1));

    const { rows } = await deps.pool.query('SELECT booking_id FROM bill_closures WHERE booking_id = ANY($1)', [[done, failed]]);
    expect(rows.map((r) => r.booking_id)).toEqual([done]);
    expect(await code(chargeDamage(deps, failed, 20_000))).toBe('ok');
    expect((await settleBooking(deps, lender, { bookingId: failed })).plan.chargesTotal).toBe(45_000);
  });

  it('the hourly job raises settlements stuck in EXECUTING or FAILED, whose renter may be owed a refund', async () => {
    const executing = await settledWithDamage();
    const failed = await settledWithDamage();
    await deps.pool.query(`UPDATE settlements SET status = 'EXECUTING', executing_since = $2 WHERE booking_id = $1`, [executing, deps.clock.now()]);
    await deps.pool.query(`UPDATE settlements SET status = 'FAILED', created_at = $2 WHERE booking_id = $1`, [failed, deps.clock.now()]);
    await lower(executing, 10_000);
    await lower(failed, 10_000);
    await runWorkers(deps);

    const early = (await runScheduledJobs(deps)).stuckSettlements.map((x) => x.bookingId);
    expect(early).toContain(failed);
    expect(early).not.toContain(executing); // may still be running
    deps.clock.tick(16 * 60_000);
    const later = (await runScheduledJobs(deps)).stuckSettlements;
    expect(later).toContainEqual(expect.objectContaining({ bookingId: executing, status: 'EXECUTING' }));
    expect(later).toContainEqual(expect.objectContaining({ bookingId: failed, status: 'FAILED' }));
  });

  it('keeps the bill closed when a provider call fails: the call may have gone through, so only a new Settle reprices', async () => {
    const { bookingId } = await returnedBooking(deps, { ...terms, deposit: 30_000 });
    await chargeDamage(deps, bookingId, 30_000);
    const capture = deps.provider.capturePaymentIntent.bind(deps.provider);
    deps.provider.capturePaymentIntent = async () => {
      throw new Error('provider timeout');
    };
    try {
      expect(await code(settleBooking(deps, lender, { bookingId }))).toContain('provider timeout');
    } finally {
      deps.provider.capturePaymentIntent = capture;
    }
    // A timeout says nothing about whether the capture happened: no new charge, but the bill can still go down.
    expect(await code(chargeDamage(deps, bookingId, 20_000))).toBe('CONFLICT');
    expect(await code(lower(bookingId, 10_000))).toBe('ok');
    expect((await runScheduledJobs(deps)).stuckSettlements).toContainEqual(expect.objectContaining({ bookingId, status: 'FAILED' }));
    // The lender settles again: priced on the bill as it is now.
    const s = await settleBooking(deps, lender, { bookingId });
    expect([s.status, s.plan.chargesTotal]).toEqual(['COMPLETED', 45_000]);
  });

  it('does not hold back a bill-entry message that raised the bill before it closed while a settlement runs', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    await chargeDamage(deps, bookingId, 20_000);
    await drainOutbox(deps);
    const settling = await deps.pool.connect();
    try {
      await settling.query('SELECT pg_advisory_lock(hashtext($1))', [`money:${bookingId}`]);
      await deps.pool.query(
        `INSERT INTO settlements (id, booking_id, status, plan, created_by, created_at) VALUES ('stl_run_${bookingId}', $1, 'EXECUTING', '{"chargesTotal":45000}', $2, now())`,
        [bookingId, lender.userId],
      );
      // The settlement priced this entry; there is nothing to refund, so there is nothing to retry.
      expect((await deps.bus.deliver(deps)).failed).toBe(0);
    } finally {
      await settling.query('SELECT pg_advisory_unlock(hashtext($1))', [`money:${bookingId}`]);
      settling.release();
    }
  });

  it('does not report a retried settlement as stuck while it is running', async () => {
    const { bookingId } = await returnedBooking(deps, terms);
    const release = deps.provider.cancelPaymentIntent.bind(deps.provider);
    deps.provider.cancelPaymentIntent = async () => {
      throw new Error('provider timeout');
    };
    try {
      await code(settleBooking(deps, lender, { bookingId }));
    } finally {
      deps.provider.cancelPaymentIntent = release;
    }
    deps.clock.tick(24 * 60 * 60_000);
    // The lender settles again a day later; the hourly job runs while the provider call is in flight.
    let duringRetry: string[] = [];
    deps.provider.cancelPaymentIntent = async (input) => {
      duringRetry = (await runScheduledJobs(deps)).stuckSettlements.map((x) => x.bookingId);
      return release(input);
    };
    try {
      expect((await settleBooking(deps, lender, { bookingId })).status).toBe('COMPLETED');
    } finally {
      deps.provider.cancelPaymentIntent = release;
    }
    expect(duringRetry).not.toContain(bookingId);
  });
});
