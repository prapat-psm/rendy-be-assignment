import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addBillEntry } from '../src/api/bill';
import { getBooking } from '../src/api/bookings';
import { settleBooking } from '../src/api/payments';
import { makeDeps } from '../src/app/deps';
import { drainOutbox } from '../src/app/workers';
import { catchUpSettlements, onPaymentSettled } from '../src/modules/booking/settlement-reaction';
import { logger } from '../src/infra/logger';
import { notify } from '../src/modules/notification/service';
import { acceptedBooking, createTestEnv, lender, returnedBooking, runScheduledJobs, runWorkers, type TestDeps } from '../src/dev/scenario';
import { isAppError } from '../src/shared/errors';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

const isPaymentSettled = (bookingId: string) => (m: { topic: string; key: string }) => m.topic === 'payment.booking.settled' && m.key === bookingId;

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (isAppError(e) ? e.code : String(e)));

/** What the lender and renter can see of a booking's completion. */
async function completion(bookingId: string) {
  const view = await getBooking(deps, lender, { bookingId });
  const { rows: outbox } = await deps.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM outbox WHERE topic = 'booking.settled' AND key = $1`, [bookingId]);
  const { rows: notes } = await deps.pool.query<{ user_id: string; body: string }>(
    `SELECT user_id, body FROM notifications WHERE booking_id = $1 AND kind = 'booking_completed' ORDER BY user_id`,
    [bookingId],
  );
  return {
    phase: view.phase,
    status: view.settlementStatus,
    settleActivities: view.activities.filter((a) => a.type === 'settle').length,
    announced: outbox[0]!.n,
    notes: notes.map((n) => [n.user_id, n.body]),
  };
}

const completed = (balance = '') => ({
  phase: 'settled',
  status: 'SETTLED',
  settleActivities: 1,
  announced: 1,
  notes: [
    ['u_lender', 'The rental is complete and settled.'],
    ['u_renter', `Your rental is complete.${balance}`],
  ],
});

describe('a settled booking is completed', () => {
  it('moves to settled and tells both sides', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });

  it('tells the renter the balance the deposit did not cover', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 30_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed(' A balance of ฿200.00 is due.'));
  });

  it('locks the bill: damage can no longer be added', async () => {
    const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
    await settleBooking(deps, lender, { bookingId });
    await runWorkers(deps);
    expect(await code(addBillEntry(deps, lender, { bookingId, kind: 'DAMAGE', amount: 5_000 }))).toBe('CONFLICT');
  });

});

/** Settles a returned booking and publishes payment's announcement, without delivering it yet. */
async function settleAndPublish() {
  const { bookingId } = await returnedBooking(deps, { pricePerDay: 20_000, deposit: 10_000 });
  await settleBooking(deps, lender, { bookingId });
  await drainOutbox(deps);
  expect(deps.bus.published.filter(isPaymentSettled(bookingId))).toHaveLength(1);
  return bookingId;
}

describe('payment.booking.settled delivered more than once', () => {
  it.each(['bus', 'catch-up'])('suppresses pre-rollout notices via %s while still completing the booking', async (source) => {
    const bookingId = await settleAndPublish();
    deps.clock.tick(1000);
    const rollout = { ...deps, config: { ...deps.config, settlementNotificationsFrom: deps.clock.now() } };
    if (source === 'catch-up') await catchUpSettlements(rollout);
    await runWorkers(rollout);
    expect(await completion(bookingId)).toEqual({ ...completed(), notes: [] });

    const current = await settleAndPublish();
    await runWorkers(rollout);
    expect(await completion(current)).toEqual(completed());
  });

  it('requires a fixed rollout cutoff in production', () => {
    try {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SETTLEMENT_NOTIFICATIONS_FROM', '');
      expect(() => makeDeps({ pool: deps.pool })).toThrow('SETTLEMENT_NOTIFICATIONS_FROM');
      vi.stubEnv('SETTLEMENT_NOTIFICATIONS_FROM', '2026-03-02T00:00:00Z');
      expect(makeDeps({ pool: deps.pool }).config.settlementNotificationsFrom).toEqual(new Date('2026-03-02T00:00:00Z'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the current balance when a completion notice is delayed', async () => {
    const bookingId = await settleAndPublish();
    await deps.pool.query(`UPDATE settlements SET outcome = jsonb_set(outcome, '{balanceDue}', '5000') WHERE booking_id = $1`, [bookingId]);
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed(' A balance of ฿50.00 is due.'));
  });

  it('a later redelivery changes nothing', async () => {
    const bookingId = await settleAndPublish();
    await runWorkers(deps);
    deps.bus.redeliver(isPaymentSettled(bookingId));
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });

  it('three copies handled at the same moment settle the booking once', async () => {
    const bookingId = await settleAndPublish();
    deps.bus.redeliver(isPaymentSettled(bookingId));
    deps.bus.redeliver(isPaymentSettled(bookingId));
    await deps.bus.deliver(deps, { concurrency: 8 });
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });
});

describe('a handler that crashes halfway', () => {
  it('leaves nothing behind, and the redelivery completes the booking', async () => {
    const bookingId = await settleAndPublish();
    // The worker dies while writing the booking.settled event, after the booking row and activity were written.
    await deps.pool.query(`
      CREATE FUNCTION crash_on_booking_settled() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.topic = 'booking.settled' THEN RAISE EXCEPTION 'worker died'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER crash_on_booking_settled BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION crash_on_booking_settled();`);
    try {
      expect((await deps.bus.deliver(deps)).failed).toBe(1);
    } finally {
      await deps.pool.query('DROP TRIGGER crash_on_booking_settled ON outbox; DROP FUNCTION crash_on_booking_settled();');
    }
    const half = await completion(bookingId);
    expect([half.status, half.settleActivities, half.announced]).toEqual(['OPEN', 0, 0]);

    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });
});

describe('booking.settled delivered more than once', () => {
  it('two copies at the same moment notify each side once', async () => {
    const bookingId = await settleAndPublish();
    await deps.bus.deliver(deps);
    await drainOutbox(deps);
    deps.bus.redeliver((m) => m.topic === 'booking.settled' && m.key === bookingId);
    await deps.bus.deliver(deps, { concurrency: 8 });
    expect(await completion(bookingId)).toEqual(completed());
  });
});

describe('payment.booking.settled lost on the bus', () => {
  it('the hourly jobs complete the booking', async () => {
    const bookingId = await settleAndPublish();
    expect(deps.bus.dropPending(isPaymentSettled(bookingId))).toBe(1);
    await runWorkers(deps);
    expect((await completion(bookingId)).status).toBe('OPEN');

    await runScheduledJobs(deps);
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });

  it('running the hourly jobs again, or a late copy of the message, changes nothing', async () => {
    const bookingId = await settleAndPublish();
    deps.bus.dropPending(isPaymentSettled(bookingId));
    await runScheduledJobs(deps);
    await runWorkers(deps);

    await runScheduledJobs(deps);
    deps.bus.redeliver(isPaymentSettled(bookingId));
    await runWorkers(deps);
    expect(await completion(bookingId)).toEqual(completed());
  });
});

describe('payment.booking.settled that does not fit the booking', () => {
  const message = (payload: unknown) => ({ id: `m_${Math.random()}`, topic: 'payment.booking.settled', key: 'k', payload, publishedAt: new Date() });

  it('refuses a booking that is not returned, so the message is not acked and ends up in dead letters', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    const handled = onPaymentSettled(deps, message({ bookingId, settlementId: 'stl_x', owed: 0, balanceDue: 0, occurredAt: new Date().toISOString() }));
    await expect(handled).rejects.toThrow(/not returned/);
    const after = await completion(bookingId);
    expect([after.phase, after.status, after.settleActivities, after.announced]).toEqual(['accepted', 'OPEN', 0, 0]);
  });

  it('ignores an unknown booking without throwing', async () => {
    const result = await onPaymentSettled(deps, message({ bookingId: 'bk_missing', settlementId: 'stl_x', owed: 0, balanceDue: 0, occurredAt: new Date().toISOString() }));
    expect(result).toBe('ignored');
  });

  it('ignores an unreadable payload without throwing', async () => {
    expect(await onPaymentSettled(deps, message({ bookingId: 'bk_x' }))).toBe('ignored');
  });
});

describe('review follow-ups', () => {
  it('notify does not mark a message handled when it had nothing to send', async () => {
    const id = `m_${Math.random()}`;
    await notify(deps, { id, topic: 'booking.settled', key: 'bk_unknown', payload: { bookingId: 'bk_unknown', settlementId: 's', balanceDue: 0, occurredAt: '' }, publishedAt: new Date() });
    const { rows } = await deps.pool.query('SELECT 1 FROM processed_messages WHERE message_id = $1', [id]);
    expect(rows).toHaveLength(0);
  });

  it('the hourly catch-up only picks bookings that are returned', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await deps.pool.query(
      `INSERT INTO settlements (id, booking_id, status, plan, outcome, created_by, created_at, closed_at)
       VALUES ($1, $2, 'COMPLETED', '{}', '{"balanceDue":0}', 'u_lender', now(), now())`,
      [`stl_${bookingId}`, bookingId],
    );
    const errors = vi.spyOn(logger, 'error');
    try {
      await catchUpSettlements(deps);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

describe('notify on other topics', () => {
  it('a redelivered booking.accepted notifies the renter once', async () => {
    const { bookingId } = await acceptedBooking(deps, { pricePerDay: 20_000 });
    await runWorkers(deps);
    deps.bus.redeliver((m) => m.topic === 'booking.accepted' && m.key === bookingId);
    deps.bus.redeliver((m) => m.topic === 'booking.accepted' && m.key === bookingId);
    await deps.bus.deliver(deps, { concurrency: 8 });
    const { rows } = await deps.pool.query(`SELECT 1 FROM notifications WHERE booking_id = $1 AND kind = 'booking_accepted'`, [bookingId]);
    expect(rows).toHaveLength(1);
  });
});
