import { drainOutbox, runScheduledJobs } from '../src/app/workers';
import { withMoneyLock } from '../src/modules/payment/money-lock';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getBooking, logActivity } from '../src/api/bookings';
import { startPayment } from '../src/api/payments';
import { applyPaymentIntent, loadBookingMoney } from '../src/modules/payment/ledger.repository';
import { handleProviderWebhook } from '../src/api/webhooks';
import { Topic } from '../src/shared/events';
import { acceptedBooking, createTestEnv, lender, payRent, renter, requestedBooking, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));
const failure = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until some Postgres session is blocked on a lock held by `pid`. */
async function waitUntilBlockedBy(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rowCount } = await deps.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
    if (rowCount) return;
    await sleep(10);
  }
  throw new Error(`nothing got blocked by backend ${pid} within ${timeoutMs} ms`);
}
const history = async (bookingId: string) => (await getBooking(deps, lender, { bookingId })).activities.map((a) => a.type);

describe('BE-2: a booking gets one decision', () => {
  it('refuses an approve the lender taps after the renter cancelled, and the renter is not told it was approved', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });

    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'accept' }))).toBe('CONFLICT');
    expect(await history(bookingId)).toEqual(['request', 'cancel']);

    await runWorkers(deps);
    const { rows } = await deps.pool.query('SELECT kind FROM notifications WHERE booking_id = $1 AND user_id = $2', [bookingId, renter.userId]);
    expect(rows.map((r) => r.kind)).not.toContain('booking_accepted');
  });

  it('refuses an action that does not fit the phase (accept twice, decline after accept, return before handover)', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'accept' }))).toBe('CONFLICT');
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'decline' }))).toBe('CONFLICT');
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'return_confirmed' }))).toBe('CONFLICT');
    expect(await history(bookingId)).toEqual(['request', 'accept']);
  });

  it('tells a renter pressing a stale Cancel on a paid booking the lender cancelled that it has already ended', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await payRent(deps, bookingId);
    await logActivity(deps, lender, { bookingId, type: 'cancel', note: 'item broke before pickup' });

    const err = await failure(logActivity(deps, renter, { bookingId, type: 'cancel' }));
    expect(isAppError(err, 'CONFLICT')).toBe(true);
    expect(err?.message).toMatch(/already ended/i);
    expect(await history(bookingId)).toEqual(['request', 'accept', 'cancel']);
  });

  it('lets only one of two co-hosts racing approve and decline win', async () => {
    for (let round = 0; round < 5; round++) {
      const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
      const results = await Promise.all([
        outcome(logActivity(deps, lender, { bookingId, type: 'accept' })),
        outcome(logActivity(deps, lender, { bookingId, type: 'decline' })),
      ]);
      expect(results.sort()).toEqual(['CONFLICT', 'ok']);
      expect((await history(bookingId)).filter((t) => t === 'accept' || t === 'decline')).toHaveLength(1);
    }
  });

  it('refuses a renter cancel while the rent payment is being recorded at the same moment', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const started = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
    const pi = await deps.provider.completeCheckout(started.intentId);
    deps.provider.takeEvents();

    // Payment is recording the rent: it holds the booking FOR SHARE and has written the PAYMENT entry, not committed yet.
    const payment = await deps.pool.connect();
    try {
      await payment.query('BEGIN');
      await applyPaymentIntent(payment, pi, pi.created);
      const paymentPid = (await payment.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      let cancelSettled = false;
      const cancel = outcome(logActivity(deps, renter, { bookingId, type: 'cancel' })).finally(() => (cancelSettled = true));
      // Commit only once the cancel is really waiting on the payment's lock (no timing guess), so the test fails without it.
      await waitUntilBlockedBy(paymentPid);
      expect(cancelSettled).toBe(false);
      await payment.query('COMMIT');
      expect(await cancel).toBe('FORBIDDEN');
    } finally {
      payment.release();
    }
    expect(await history(bookingId)).toEqual(['request', 'accept']);
  });

  it.each([0, 3_000, 20_000])('refunds late rent when %i satang was already refunded outside the app', async (alreadyRefunded) => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const input = { bookingId, purpose: 'RENT' as const, requestId: randomUUID() };
    const { intentId } = await startPayment(deps, renter, input);
    await logActivity(deps, renter, { bookingId, type: 'cancel' });
    await runWorkers(deps);
    expect(await outcome(startPayment(deps, renter, input))).toBe('CONFLICT');
    await deps.provider.completeCheckout(intentId);
    const events = deps.provider.takeEvents().reverse();
    for (const event of [...events, ...events]) expect((await handleProviderWebhook(deps, event)).status).toBe(200);
    if (alreadyRefunded) await deps.provider.dashboardRefund(intentId, alreadyRefunded);

    await runWorkers(deps);
    expect(deps.bus.redeliver((m) => m.key === bookingId && m.topic === Topic.LateRentPayment)).toBe(1);
    await runWorkers(deps);
    const refunds = await deps.provider.listRefunds(intentId);
    expect(refunds.map((r) => r.amount).sort((a, b) => a - b)).toEqual(
      [alreadyRefunded, 20_000 - alreadyRefunded].filter(Boolean).sort((a, b) => a - b),
    );
    expect((await loadBookingMoney(deps.pool, bookingId)).netPaid).toBe(0);
    expect(deps.bus.deadLetters).toHaveLength(0);
  });

  it('refunds late rent in the hourly job when the bus gave up because the money lock stayed busy', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const { intentId } = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });
    await runWorkers(deps);
    await deps.provider.completeCheckout(intentId);
    for (const event of deps.provider.takeEvents()) await handleProviderWebhook(deps, event);

    // A long money operation (a settlement calling the provider) holds the lock through every delivery attempt.
    let unlock!: () => void;
    const busy = new Promise<void>((resolve) => (unlock = resolve));
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (locked = resolve));
    const holder = withMoneyLock(deps, bookingId, 'wait', async () => {
      locked();
      await busy;
    });
    await held;
    try {
      await runWorkers(deps);
    } finally {
      unlock();
      await holder;
    }
    const parked = deps.bus.deadLetters.filter((d) => d.message.key === bookingId);
    expect(parked.map((d) => d.message.topic)).toEqual([Topic.LateRentPayment]);
    expect(await deps.provider.listRefunds(intentId)).toHaveLength(0);

    await runScheduledJobs(deps);
    expect((await deps.provider.listRefunds(intentId)).map((r) => r.amount)).toEqual([20_000]);
    expect((await loadBookingMoney(deps.pool, bookingId)).netPaid).toBe(0);

    await runScheduledJobs(deps);
    expect(await deps.provider.listRefunds(intentId)).toHaveLength(1);
    const others = deps.bus.deadLetters.filter((d) => d.message.key !== bookingId);
    deps.bus.deadLetters.length = 0;
    deps.bus.deadLetters.push(...others);
  });

  it('requeues duplicate deliveries without holding pool connections while a refund is in progress', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const { intentId } = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });
    await runWorkers(deps);
    await deps.provider.completeCheckout(intentId);
    for (const event of deps.provider.takeEvents()) await handleProviderWebhook(deps, event);
    await drainOutbox(deps);

    const release = deps.provider.hold('listRefunds');
    const first = deps.bus.deliver(deps);
    const duplicates = deps.pool.options.max - 1;
    const watchdog = setTimeout(release, 3000);
    try {
      await release.arrived;
      for (let i = 0; i < duplicates; i++) {
        expect(deps.bus.redeliver((m) => m.key === bookingId && m.topic === Topic.LateRentPayment)).toBe(1);
      }
      expect(await deps.bus.deliver(deps, { concurrency: duplicates })).toEqual({ delivered: 0, failed: duplicates });
      expect(deps.bus.pending()).toBe(duplicates);
    } finally {
      clearTimeout(watchdog);
      release();
      await first;
    }
    await runWorkers(deps);
    expect(deps.bus.deadLetters).toHaveLength(0);
    expect(await deps.provider.listRefunds(intentId)).toHaveLength(1);
    expect((await loadBookingMoney(deps.pool, bookingId)).netPaid).toBe(0);
  });

  it('recovers a provider refund whose response was lost before recording it', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const { intentId } = await startPayment(deps, renter, { bookingId, purpose: 'RENT', requestId: randomUUID() });
    await logActivity(deps, renter, { bookingId, type: 'cancel' });
    await deps.provider.completeCheckout(intentId);
    for (const event of deps.provider.takeEvents()) await handleProviderWebhook(deps, event);
    const create = deps.provider.createRefund.bind(deps.provider);
    const spy = vi.spyOn(deps.provider, 'createRefund').mockImplementationOnce(async (input) => {
      await create(input);
      throw new Error('provider response lost');
    });
    try {
      await runWorkers(deps);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await deps.provider.listRefunds(intentId)).toHaveLength(1);
      expect((await loadBookingMoney(deps.pool, bookingId)).netPaid).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the outbox unchanged for forbidden and conflicting decisions on a paid in-rental booking', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await payRent(deps, bookingId);
    await logActivity(deps, lender, { bookingId, type: 'handover' });
    const messages = () => deps.pool.query('SELECT message_id FROM outbox WHERE key = $1 ORDER BY id', [bookingId]);
    const before = await messages();
    expect(await outcome(logActivity(deps, lender, { bookingId, type: 'cancel' }))).toBe('CONFLICT');
    expect(await outcome(logActivity(deps, renter, { bookingId, type: 'accept' }))).toBe('FORBIDDEN');
    expect((await messages()).rows).toEqual(before.rows);
  });

  it('rejects a conflicting direct SQL decision even when both writers bypass the booking service', async () => {
    const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
    const sql = `INSERT INTO booking_activities (booking_id, type, actor_id, actor_role, created_at)
      VALUES ($1, $2, 'cohost', 'LENDER', now())`;
    const writer = await deps.pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(sql, [bookingId, 'accept']);
      const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const rejected = deps.pool.query(sql, [bookingId, 'decline']).then(() => null, (err) => err.code);
      await waitUntilBlockedBy(pid);
      await writer.query('COMMIT');
      expect(await rejected).toBe('23514');
    } catch (err) {
      await writer.query('ROLLBACK');
      throw err;
    } finally {
      writer.release();
    }
    await deps.pool.query(sql, [bookingId, 'cancel']);
    await expect(deps.pool.query(sql, [bookingId, 'accept'])).rejects.toMatchObject({ code: '23514' });
    expect(await history(bookingId)).toEqual(['request', 'accept', 'cancel']);
  });

  describe('edge cases', () => {
    it('never records an approve after a cancel when the two race', async () => {
      for (let round = 0; round < 5; round++) {
        const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
        const [accept, cancel] = await Promise.all([
          outcome(logActivity(deps, lender, { bookingId, type: 'accept' })),
          outcome(logActivity(deps, renter, { bookingId, type: 'cancel' })),
        ]);
        // Accept then cancel is valid (the renter may cancel an accepted, unpaid booking); cancel then accept is not.
        const types = await history(bookingId);
        if (accept === 'ok') expect([cancel, types]).toEqual(['ok', ['request', 'accept', 'cancel']]);
        else expect([accept, cancel, types]).toEqual(['CONFLICT', 'ok', ['request', 'cancel']]);
      }
    });

    it('answers a double-tapped decline once and refuses an approve after it as ended', async () => {
      const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
      const taps = await Promise.all([
        outcome(logActivity(deps, lender, { bookingId, type: 'decline' })),
        outcome(logActivity(deps, lender, { bookingId, type: 'decline' })),
      ]);
      expect(taps.sort()).toEqual(['CONFLICT', 'ok']);
      const err = await failure(logActivity(deps, lender, { bookingId, type: 'accept' }));
      expect(isAppError(err, 'CONFLICT')).toBe(true);
      expect(err?.message).toMatch(/already ended \(declined\)/);
      expect(await history(bookingId)).toEqual(['request', 'decline']);
    });

    it('still lets either side add a note to an ended booking', async () => {
      const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
      await logActivity(deps, lender, { bookingId, type: 'decline' });
      expect(await outcome(logActivity(deps, renter, { bookingId, type: 'note', note: 'ok, thanks' }))).toBe('ok');
      expect(await outcome(logActivity(deps, lender, { bookingId, type: 'note', note: 'sorry' }))).toBe('ok');
    });

    it('keeps FORBIDDEN ahead of CONFLICT: a renter cannot accept, even a cancelled booking', async () => {
      const { bookingId } = await requestedBooking(deps, { pricePerDay: 20_000 });
      await logActivity(deps, renter, { bookingId, type: 'cancel' });
      expect(await outcome(logActivity(deps, renter, { bookingId, type: 'accept' }))).toBe('FORBIDDEN');
    });
  });
});
