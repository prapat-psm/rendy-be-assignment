import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getBooking, logActivity } from '../src/api/bookings';
import { startPayment } from '../src/api/payments';
import { applyPaymentIntent } from '../src/modules/payment/ledger.repository';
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
