import type { Queryable } from '../../infra/db/pool';
import type { Satang } from '../../shared/money';

export type Listing = {
  id: string;
  lenderId: string;
  title: string;
  description: string;
  category: string;
  pricePerDay: Satang;
  shippingFee: Satang;
  deposit: Satang;
  active: boolean;
  createdAt: Date;
};

type Row = {
  id: string;
  lender_id: string;
  title: string;
  description: string;
  category: string;
  price_per_day: number;
  shipping_fee: number;
  deposit: number;
  active: boolean;
  created_at: Date;
};

export const toListing = (r: Row): Listing => ({
  id: r.id,
  lenderId: r.lender_id,
  title: r.title,
  description: r.description,
  category: r.category,
  pricePerDay: r.price_per_day,
  shippingFee: r.shipping_fee,
  deposit: r.deposit,
  active: r.active,
  createdAt: r.created_at,
});

export async function findListing(db: Queryable, id: string): Promise<Listing | null> {
  const { rows } = await db.query<Row>('SELECT * FROM listings WHERE id = $1', [id]);
  return rows[0] ? toListing(rows[0]) : null;
}

export async function insertListing(db: Queryable, l: Listing): Promise<void> {
  await db.query(
    `INSERT INTO listings (id, lender_id, title, description, category, price_per_day, shipping_fee, deposit, active, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [l.id, l.lenderId, l.title, l.description, l.category, l.pricePerDay, l.shippingFee, l.deposit, l.active, l.createdAt],
  );
}

export async function queryListings(db: Queryable, sql: string, params: unknown[]): Promise<Listing[]> {
  const { rows } = await db.query<Row>(sql, params);
  return rows.map(toListing);
}
