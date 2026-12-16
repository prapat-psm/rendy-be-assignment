import pg from 'pg';
import { defaultDatabaseUrl } from './src/infra/db/pool';

/** Waits for Postgres (started with `npm run db:up`). Each test file then creates and migrates its own schema. */
export default async function setup(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString: defaultDatabaseUrl() });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (err) {
      last = err;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Postgres is not reachable at ${defaultDatabaseUrl()} (run npm run db:up): ${String(last)}`);
}
