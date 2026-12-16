import type { Queryable } from '../../infra/db/pool';
import type { Satang } from '../../shared/money';
import { queryListings, type Listing } from './repository';

export type ListingQuery = {
  keyword?: string;
  category?: string;
  maxPricePerDay?: Satang;
  limit?: number;
};

/** `%` and `_` typed by a user are literal characters, not wildcards. */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Every keyword must appear in the title or the description. */
export function buildSearch(query: ListingQuery): { sql: string; params: unknown[] } {
  const where: string[] = ['active'];
  const params: unknown[] = [];
  const words = (query.keyword ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  for (const word of words) {
    params.push(`%${escapeLike(word)}%`);
    where.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length})`);
  }
  if (query.category) {
    params.push(query.category);
    where.push(`category = $${params.length}`);
  }
  if (query.maxPricePerDay !== undefined) {
    params.push(query.maxPricePerDay);
    where.push(`price_per_day <= $${params.length}`);
  }
  params.push(Math.min(Math.max(query.limit ?? 20, 1), 100));
  return { sql: `SELECT * FROM listings WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id LIMIT $${params.length}`, params };
}

export async function searchListings(db: Queryable, query: ListingQuery): Promise<Listing[]> {
  const { sql, params } = buildSearch(query);
  return queryListings(db, sql, params);
}
