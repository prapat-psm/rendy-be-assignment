import type { PoolClient, Queryable } from '../../infra/db/pool';
import type { Satang } from '../../shared/money';
import type { BillEntry, BillEntryKind } from './types';

type Row = { id: number; booking_id: string; kind: BillEntryKind; amount: number; note: string | null; created_by: string; created_at: Date };

export async function insertEntry(
  db: Queryable,
  e: { bookingId: string; kind: BillEntryKind; amount: Satang; note: string | null; createdBy: string; at: Date },
): Promise<BillEntry> {
  const { rows } = await db.query<Row>(
    `INSERT INTO bill_entries (booking_id, kind, amount, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [e.bookingId, e.kind, e.amount, e.note, e.createdBy, e.at],
  );
  return toEntry(rows[0]!);
}

export async function listEntries(db: Queryable, bookingId: string): Promise<BillEntry[]> {
  const { rows } = await db.query<Row>('SELECT * FROM bill_entries WHERE booking_id = $1 ORDER BY id', [bookingId]);
  return rows.map(toEntry);
}

/** `charges_total` from the bill_summary view; null when the booking has no bill. */
export async function chargesTotalOf(db: Queryable, bookingId: string): Promise<Satang | null> {
  const { rows } = await db.query<{ charges_total: number }>('SELECT charges_total FROM bill_summary WHERE booking_id = $1', [bookingId]);
  return rows[0] ? Number(rows[0].charges_total) : null;
}

export async function isBillClosed(tx: PoolClient, bookingId: string): Promise<boolean> {
  const { rows } = await tx.query('SELECT 1 FROM bill_closures WHERE booking_id = $1', [bookingId]);
  return rows.length > 0;
}

/**
 * Payment is about to price a settlement: no more charges on this bill. Closes it (once; a retried settlement finds it
 * closed) and returns charges_total read after the lock, so it includes every entry committed before the closure.
 */
export async function closeLockedBill(tx: PoolClient, input: { bookingId: string; settlementId: string; at: Date }): Promise<{ chargesTotal: Satang }> {
  const chargesTotal = (await chargesTotalOf(tx, input.bookingId)) ?? 0;
  await tx.query(
    `INSERT INTO bill_closures (booking_id, settlement_id, priced_total, closed_at) VALUES ($1, $2, $3, $4) ON CONFLICT (booking_id) DO NOTHING`,
    [input.bookingId, input.settlementId, chargesTotal, input.at],
  );
  return { chargesTotal };
}

const toEntry = (r: Row): BillEntry => ({
  id: Number(r.id),
  bookingId: r.booking_id,
  kind: r.kind,
  amount: r.amount,
  note: r.note,
  createdBy: r.created_by,
  createdAt: r.created_at,
});
