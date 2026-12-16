import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import { logger } from '../../infra/logger';
import type { BusMessage } from '../../infra/outbox/bus';
import { enqueue } from '../../infra/outbox/outbox';
import { Topic, type PaymentBookingSettledPayload } from '../../shared/events';
import * as repo from './repository';

function parse(payload: unknown): PaymentBookingSettledPayload | null {
  const p = payload as Partial<PaymentBookingSettledPayload> | null;
  if (!p || typeof p.bookingId !== 'string' || typeof p.settlementId !== 'string') return null;
  if (!Number.isSafeInteger(p.balanceDue) || !Number.isSafeInteger(p.owed)) return null;
  return p as PaymentBookingSettledPayload;
}

/**
 * Payment finished a settlement: the booking is settled. Locks the bill (bill entries are refused once SETTLED), logs
 * the SYSTEM `settle` activity and announces `booking.settled` for the dashboards and notifications.
 */
export async function onPaymentSettled(deps: Deps, message: BusMessage): Promise<'applied' | 'duplicate' | 'ignored'> {
  const event = parse(message.payload);
  if (!event) {
    logger.error('payment.booking.settled: unreadable payload', { messageId: message.id });
    return 'ignored';
  }
  const booking = await repo.findBooking(deps.pool, event.bookingId);
  if (!booking) {
    logger.error('payment.booking.settled: unknown booking', { bookingId: event.bookingId });
    return 'ignored';
  }

  const at = deps.clock.now();
  const applied = await withTransaction(deps.pool, async (tx) => {
    // Copies of this message can arrive at the same moment: decide under the booking row lock, not before it.
    const { rows } = await tx.query<{ settlement_status: string }>('SELECT settlement_status FROM bookings WHERE id = $1 FOR UPDATE', [booking.id]);
    if (rows[0]?.settlement_status === 'SETTLED') return false;
    await repo.markSettled(tx, booking.id, event.settlementId, at);
    await repo.insertActivity(tx, { bookingId: booking.id, type: 'settle', actorId: 'payment', actorRole: 'SYSTEM', note: `settlement ${event.settlementId}`, at });
    // In the same transaction: the event exists exactly when the settlement does, even if the worker dies here.
    await enqueue(tx, {
      topic: Topic.BookingSettled,
      key: booking.id,
      payload: { bookingId: booking.id, settlementId: event.settlementId, balanceDue: event.balanceDue, occurredAt: at.toISOString() },
      at,
    });
    return true;
  });
  return applied ? 'applied' : 'duplicate';
}
