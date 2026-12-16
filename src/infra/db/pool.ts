import pg from 'pg';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
/** Anything that can run a query: the pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'> | pg.PoolClient;

export const defaultDatabaseUrl = (): string =>
  process.env.DATABASE_URL ?? `postgres://postgres:postgres@localhost:${process.env.PGPORT ?? '54329'}/lendlot`;

// bigint (count, sum) comes back as a string by default; every bigint here is a satang amount or an id that fits.
pg.types.setTypeParser(20, (v) => Number(v));

export function createPool(opts: { connectionString?: string; schema?: string; max?: number } = {}): Pool {
  return new pg.Pool({
    connectionString: opts.connectionString ?? defaultDatabaseUrl(),
    max: opts.max ?? 10,
    ...(opts.schema ? { options: `-c search_path=${opts.schema}` } : {}),
  });
}

export async function withTransaction<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
