import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import { enqueue } from '../../infra/outbox/outbox';
import { Topic, type PaymentBookingSettledPayload } from '../../shared/events';
import type { Satang } from '../../shared/money';
import { bookingPhase } from './lifecycle';
import * as repo from './repository';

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
  event: { bookingId: string; settlementId: string; balanceDue: Satang },
): Promise<SettleResult> {
  const booking = await repo.findBooking(deps.pool, event.bookingId);
  if (!booking) {
    logger.error('payment.booking.settled: unknown booking', { bookingId: event.bookingId });
    return 'ignored';
  }

  const at = deps.clock.now();
  return withTransaction(deps.pool, async (tx) => {
    // Copies of this message can arrive at the same moment: decide under the booking row lock, not before it.
    const { rows } = await tx.query<{ settlement_status: string }>('SELECT settlement_status FROM bookings WHERE id = $1 FOR UPDATE', [booking.id]);
    if (rows[0]?.settlement_status === 'SETTLED') return 'duplicate';
    const phase = bookingPhase((await repo.listActivities(tx, booking.id)).map((a) => a.type));
    if (phase !== 'returned') {
      // Payment only settles returned bookings, so this is a bug elsewhere: leave the booking alone and say so.
      logger.error('payment.booking.settled: booking is not returned', { bookingId: booking.id, settlementId: event.settlementId, phase });
      return 'ignored';
    }
    await repo.markSettled(tx, booking.id, event.settlementId, at);
    await repo.insertActivity(tx, { bookingId: booking.id, type: 'settle', actorId: 'payment', actorRole: 'SYSTEM', note: `settlement ${event.settlementId}`, at });
    // In the same transaction: the event exists exactly when the settlement does, even if the worker dies here.
    await enqueue(tx, {
      topic: Topic.BookingSettled,
      key: booking.id,
      payload: { bookingId: booking.id, settlementId: event.settlementId, balanceDue: event.balanceDue, occurredAt: at.toISOString() },
      at,
    });
    return 'applied';
  });
}

/** Settlements applied per hourly run, so a backlog is worked off over several runs instead of all at once. */
const CATCH_UP_BATCH = 100;

/**
 * Hourly backstop for a lost `payment.booking.settled`: every finished settlement whose booking is still OPEN is
 * applied through `applySettlement`, so it is safe alongside a late copy of the message.
 */
export async function catchUpSettlements(deps: Deps): Promise<{ applied: number; errors: number }> {
  const { rows } = await deps.pool.query<{ booking_id: string; id: string; balance_due: number | null }>(
    `SELECT s.booking_id, s.id, (s.outcome->>'balanceDue')::bigint AS balance_due
       FROM settlements s JOIN bookings b ON b.id = s.booking_id
      WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE') AND b.settlement_status = 'OPEN'
        -- Only bookings in phase 'returned' (see lifecycle.ts), so a stuck one is not retried and logged every hour.
        AND EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type = 'return_confirmed')
        AND NOT EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type IN ('settle', 'decline', 'cancel'))
      ORDER BY s.closed_at
      LIMIT $1`,
    [CATCH_UP_BATCH],
  );
  let applied = 0;
  let errors = 0;
  for (const r of rows) {
    try {
      const result = await applySettlement(deps, { bookingId: r.booking_id, settlementId: r.id, balanceDue: Number(r.balance_due ?? 0) });
      if (result === 'applied') applied += 1;
    } catch (err) {
      errors += 1;
      logger.error('settlement catch-up failed; will retry', { bookingId: r.booking_id, error: String(err) });
    }
  }
  return { applied, errors };
}
