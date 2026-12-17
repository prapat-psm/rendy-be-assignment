import type { Deps } from '../../app/deps';
import { withTransaction } from '../../infra/db/pool';
import type { BusMessage } from '../../infra/outbox/bus';
import { Topic, type BillEntryAddedPayload, type BookingEventPayload, type BookingSettledPayload } from '../../shared/events';
import { formatTHB } from '../../shared/money';

type Note = { userId: string; kind: string; body: string };

async function participants(deps: Deps, bookingId: string): Promise<{ renterId: string; lenderId: string } | null> {
  const { rows } = await deps.pool.query<{ renter_id: string; lender_id: string }>('SELECT renter_id, lender_id FROM bookings WHERE id = $1', [bookingId]);
  return rows[0] ? { renterId: rows[0].renter_id, lenderId: rows[0].lender_id } : null;
}

async function compose(deps: Deps, message: BusMessage): Promise<Note[]> {
  switch (message.topic) {
    case Topic.BookingAccepted: {
      const p = message.payload as BookingEventPayload;
      return [{ userId: p.renterId, kind: 'booking_accepted', body: 'Your booking was approved. Pay now to confirm it.' }];
    }
    case Topic.BookingDeclined: {
      const p = message.payload as BookingEventPayload;
      return [{ userId: p.renterId, kind: 'booking_declined', body: 'The lender declined your booking request.' }];
    }
    case Topic.BookingCancelled: {
      const p = message.payload as BookingEventPayload;
      const other = p.actorId === p.renterId ? p.lenderId : p.renterId;
      return [{ userId: other, kind: 'booking_cancelled', body: 'The booking was cancelled.' }];
    }
    case Topic.BookingSettled: {
      const p = message.payload as BookingSettledPayload;
      const cutoff = deps.config.settlementNotificationsFrom;
      if (cutoff && Date.parse(p.occurredAt) < cutoff.getTime()) return [];
      const who = await participants(deps, p.bookingId);
      if (!who) return [];
      // A delayed notice should reflect payments recorded since the original settlement.
      const { rows } = await deps.pool.query<{ balance: number | null }>(
        `SELECT (outcome->>'balanceDue')::bigint AS balance FROM settlements WHERE id = $1 AND booking_id = $2`,
        [p.settlementId, p.bookingId],
      );
      const balance = rows[0]?.balance;
      if (balance == null) throw new Error('Missing settlement balance for notification');
      const extra = balance > 0 ? ` A balance of ${formatTHB(balance)} is due.` : '';
      return [
        { userId: who.renterId, kind: 'booking_completed', body: `Your rental is complete.${extra}` },
        { userId: who.lenderId, kind: 'booking_completed', body: 'The rental is complete and settled.' },
      ];
    }
    case Topic.BillEntryAdded: {
      const p = message.payload as BillEntryAddedPayload;
      const who = await participants(deps, p.bookingId);
      if (!who) return [];
      return [{ userId: who.renterId, kind: 'bill_changed', body: `The lender updated your bill (${p.kind} ${formatTHB(p.amount)}).` }];
    }
    default:
      return [];
  }
}

const CONSUMER = 'notification';

/**
 * Sends (stores) the notification a bus message calls for, once per message. The message id goes into
 * `processed_messages` in the same transaction as the notifications: a redelivered copy finds it there (a concurrent
 * one waits on the primary key until the first commits) and stores nothing.
 */
export async function notify(deps: Deps, message: BusMessage): Promise<void> {
  const bookingId = (message.payload as { bookingId: string }).bookingId;
  const notes = await compose(deps, message);
  // Nothing to send (for example the booking is not visible yet): leave the message unmarked so a redelivery can try again.
  if (notes.length === 0) return;
  await withTransaction(deps.pool, async (tx) => {
    const { rowCount } = await tx.query(
      'INSERT INTO processed_messages (consumer, message_id, processed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [CONSUMER, message.id, deps.clock.now()],
    );
    if (rowCount === 0) return;
    for (const note of notes) {
      await tx.query('INSERT INTO notifications (user_id, booking_id, kind, body, created_at) VALUES ($1, $2, $3, $4, $5)', [
        note.userId,
        bookingId,
        note.kind,
        note.body,
        deps.clock.now(),
      ]);
    }
  });
}
