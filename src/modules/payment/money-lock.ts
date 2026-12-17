import type { Deps } from '../../app/deps';

/**
 * One money operation per booking at a time (settling, squaring up). A Postgres advisory lock held on its own
 * connection for the whole operation, which includes calls to the provider, so it is not a transaction lock.
 * 'skip' returns null at once when another operation holds it; 'wait' queues behind it.
 *
 * Lock order: this lock first, then the booking row (`FOR UPDATE` in `closeBill`, `FOR SHARE` when recording money).
 * Never take this lock with 'wait' while holding the booking row: `addBillEntry` and booking's own changes hold the row
 * first, and a 'wait' behind a settlement that wants the row would deadlock. Every caller today uses 'skip'.
 */
export async function withMoneyLock<T>(deps: Pick<Deps, 'pool'>, bookingId: string, mode: 'wait' | 'skip', fn: () => Promise<T>): Promise<T | null> {
  const key = `money:${bookingId}`;
  const client = await deps.pool.connect();
  try {
    if (mode === 'skip') {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
      if (!rows[0]?.ok) return null;
    } else {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    }
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  } finally {
    client.release();
  }
}
