import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import { enqueue } from '../../infra/outbox/outbox';
import { Topic, type PaymentBookingSettledPayload } from '../../shared/events';
import type { Satang } from '../../shared/money';
import { bookingPhase } from './lifecycle';
import * as repo from './repository';
import { ACTIVITY_TYPES } from './types';

export type SettleResult = 'applied' | 'duplicate' | 'ignored';

function parse(payload: unknown): PaymentBookingSettledPayload | null {
  const p = payload as Partial<PaymentBookingSettledPayload> | null;
  if (!p || typeof p.bookingId !== 'string' || typeof p.settlementId !== 'string') return null;
  if (!Number.isSafeInteger(p.balanceDue) || !Number.isSafeInteger(p.owed)) return null;
  return p as PaymentBookingSettledPayload;
}

/**
 * Payment finished a settlement: the booking is settled. Locks the bill (bill entries are refused once SETTLED), logs
 * the SYSTEM `settle` activity and announces `booking.settled` for the dashboards and notifications.
 *
 * Safe under the bus's at-least-once delivery: copies at the same moment queue on the booking row lock, the state is
 * decided under that lock, and the status, the activity and the outbox row commit together or not at all.
 */
export async function onPaymentSettled(deps: Deps, message: BusMessage): Promise<SettleResult> {
  const event = parse(message.payload);
  if (!event) {
    logger.error('payment.booking.settled: unreadable payload', { messageId: message.id });
    return 'ignored';
  }
  return applySettlement(deps, event);
}

/** Marks a booking settled, once. Shared by the bus handler and the hourly catch-up. */
export async function applySettlement(
  deps: Deps,
  event: { bookingId: string; settlementId: string; balanceDue: Satang; occurredAt?: string },
): Promise<SettleResult> {
  const at = deps.clock.now();
  return withTransaction(deps.pool, async (tx) => {
    // Copies of this message can arrive at the same moment: decide under the booking row lock, not before it.
    const booking = await repo.lockBooking(tx, event.bookingId);
    if (!booking) {
      logger.error('payment.booking.settled: unknown booking', { bookingId: event.bookingId });
      return 'ignored';
    }
    if (booking.settlementStatus === 'SETTLED') return 'duplicate';
    const phase = bookingPhase((await repo.listActivities(tx, booking.id)).map((a) => a.type));
    if (phase !== 'returned') {
      // Payment only settles returned bookings, and it reads return_confirmed before it settles, so this is a bug
      // elsewhere. Throw rather than ack: the bus retries and then parks the message in dead letters, where it is seen.
      throw new Error(`payment.booking.settled: booking ${booking.id} is not returned (phase ${phase}, settlement ${event.settlementId})`);
    }
    await repo.markSettled(tx, booking.id, event.settlementId, at);
    await repo.insertActivity(tx, { bookingId: booking.id, type: 'settle', actorId: 'payment', actorRole: 'SYSTEM', note: `settlement ${event.settlementId}`, at });
    // In the same transaction: the event exists exactly when the settlement does, even if the worker dies here.
    await enqueue(tx, {
      topic: Topic.BookingSettled,
      key: booking.id,
      payload: { bookingId: booking.id, settlementId: event.settlementId, balanceDue: event.balanceDue, occurredAt: event.occurredAt ?? at.toISOString() },
      at,
    });
    return 'applied';
  });
}

/**
 * Activities that move a booking out of 'returned', read from `bookingPhase` itself so the catch-up query cannot drift
 * from the lifecycle when an activity type is added.
 */
const LEAVE_RETURNED: string[] = ACTIVITY_TYPES.filter((t) => bookingPhase(['return_confirmed', t]) !== 'returned');

/** Settlements applied per hourly run, so a backlog is worked off over several runs instead of all at once. */
const CATCH_UP_BATCH = 100;

/**
 * Hourly backstop for a lost `payment.booking.settled`: every finished settlement whose booking is still OPEN is
 * applied through `applySettlement`, so it is safe alongside a late copy of the message.
 */
export async function catchUpSettlements(deps: Deps): Promise<{ applied: number; errors: number }> {
  const { rows } = await deps.pool.query<{ booking_id: string; id: string; closed_at: Date | null; balance_due: number | null }>(
    `SELECT s.booking_id, s.id, s.closed_at, (s.outcome->>'balanceDue')::bigint AS balance_due
       FROM settlements s JOIN bookings b ON b.id = s.booking_id
      WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE') AND b.settlement_status = 'OPEN'
        -- Only bookings in phase 'returned', so a stuck one does not hold the head of the batch every hour.
        AND EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type = 'return_confirmed')
        AND NOT EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type = ANY($2))
      ORDER BY s.closed_at
      LIMIT $1`,
    [CATCH_UP_BATCH, LEAVE_RETURNED],
  );
  let applied = 0;
  let errors = 0;
  for (const r of rows) {
    try {
      if (r.balance_due === null) throw new Error('Missing settlement balance');
      const result = await applySettlement(deps, {
        bookingId: r.booking_id,
        settlementId: r.id,
        balanceDue: r.balance_due,
        occurredAt: r.closed_at?.toISOString(),
      });
      if (result === 'applied') applied += 1;
    } catch (err) {
      errors += 1;
      logger.error('settlement catch-up failed; will retry', { bookingId: r.booking_id, error: String(err) });
    }
  }
  return { applied, errors };
}
