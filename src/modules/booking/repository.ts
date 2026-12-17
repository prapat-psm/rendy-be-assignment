import type { Queryable } from '../../infra/db/pool';
import type { ActivityType, ActorRole, Booking, BookingActivity } from './types';

type BookingRow = {
  id: string;
  listing_id: string;
  renter_id: string;
  lender_id: string;
  start_date: string;
  end_date: string;
  deposit_amount: number;
  settlement_status: 'OPEN' | 'SETTLED';
  settlement_id: string | null;
  settled_at: Date | null;
  created_at: Date;
};

const SELECT_BOOKING = `SELECT id, listing_id, renter_id, lender_id, to_char(start_date, 'YYYY-MM-DD') AS start_date,
  to_char(end_date, 'YYYY-MM-DD') AS end_date, deposit_amount, settlement_status, settlement_id, settled_at, created_at FROM bookings`;

const toBooking = (r: BookingRow): Booking => ({
  id: r.id,
  listingId: r.listing_id,
  renterId: r.renter_id,
  lenderId: r.lender_id,
  startDate: r.start_date,
  endDate: r.end_date,
  depositAmount: r.deposit_amount,
  settlementStatus: r.settlement_status,
  settlementId: r.settlement_id,
  settledAt: r.settled_at,
  createdAt: r.created_at,
});

export async function findBooking(db: Queryable, id: string): Promise<Booking | null> {
  const { rows } = await db.query<BookingRow>(`${SELECT_BOOKING} WHERE id = $1`, [id]);
  return rows[0] ? toBooking(rows[0]) : null;
}

export async function insertBooking(db: Queryable, b: Omit<Booking, 'settlementStatus' | 'settlementId' | 'settledAt'>): Promise<void> {
  await db.query(
    `INSERT INTO bookings (id, listing_id, renter_id, lender_id, start_date, end_date, deposit_amount, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [b.id, b.listingId, b.renterId, b.lenderId, b.startDate, b.endDate, b.depositAmount, b.createdAt],
  );
}

type ActivityRow = { id: number; booking_id: string; type: ActivityType; actor_id: string; actor_role: ActorRole; note: string | null; created_at: Date };

const toActivity = (r: ActivityRow): BookingActivity => ({
  id: Number(r.id),
  bookingId: r.booking_id,
  type: r.type,
  actorId: r.actor_id,
  actorRole: r.actor_role,
  note: r.note,
  createdAt: r.created_at,
});

export async function listActivities(db: Queryable, bookingId: string): Promise<BookingActivity[]> {
  const { rows } = await db.query<ActivityRow>('SELECT * FROM booking_activities WHERE booking_id = $1 ORDER BY id', [bookingId]);
  return rows.map(toActivity);
}

export async function insertActivity(
  db: Queryable,
  a: { bookingId: string; type: ActivityType; actorId: string; actorRole: ActorRole; note?: string | null; at: Date },
): Promise<BookingActivity> {
  const { rows } = await db.query<ActivityRow>(
    `INSERT INTO booking_activities (booking_id, type, actor_id, actor_role, note, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [a.bookingId, a.type, a.actorId, a.actorRole, a.note ?? null, a.at],
  );
  return toActivity(rows[0]!);
}

/** Bookings on a listing that still hold their dates. */
export async function overlappingBookings(db: Queryable, listingId: string, startDate: string, endDate: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT b.id FROM bookings b
      WHERE b.listing_id = $1 AND b.start_date <= $3 AND b.end_date >= $2
        AND EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type = 'accept')
        AND NOT EXISTS (SELECT 1 FROM booking_activities a WHERE a.booking_id = b.id AND a.type IN ('cancel', 'decline'))`,
    [listingId, startDate, endDate],
  );
  return rows.map((r) => r.id);
}

/**
 * Takes the booking row FOR UPDATE inside `tx` and returns it, or null if there is no such booking. The lock every
 * change to a booking goes through; concurrent changes to the same booking queue here.
 */
export async function lockBooking(tx: Queryable, id: string): Promise<Booking | null> {
  const { rows } = await tx.query<BookingRow>(`${SELECT_BOOKING} WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ? toBooking(rows[0]) : null;
}

export async function markSettled(db: Queryable, bookingId: string, settlementId: string, at: Date): Promise<void> {
  await db.query(`UPDATE bookings SET settlement_status = 'SETTLED', settlement_id = $2, settled_at = $3 WHERE id = $1`, [bookingId, settlementId, at]);
}

/** Rent the renter has paid, as payment recorded it (payment's ledger is the source; booking only reads it). */
export async function paidAmount(db: Queryable, bookingId: string): Promise<number> {
  const { rows } = await db.query<{ paid: number }>(
    `SELECT coalesce(sum(amount), 0)::bigint AS paid FROM ledger_entries WHERE booking_id = $1 AND kind = 'PAYMENT'`,
    [bookingId],
  );
  return Number(rows[0]?.paid ?? 0);
}
