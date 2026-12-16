import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runMigrations } from './migrate';
import { createPool, defaultDatabaseUrl, type Pool } from './pool';

/**
 * A database of its own for one test file: a fresh schema with every migration applied. Test files run in parallel,
 * each in its own schema, so they never see each other's rows.
 */
export async function createTestDb(): Promise<{ pool: Pool; schema: string; drop(): Promise<void> }> {
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const admin = new pg.Client({ connectionString: defaultDatabaseUrl() });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = createPool({ schema, max: 12 });
  await runMigrations(pool);
  return {
    pool,
    schema,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: defaultDatabaseUrl() });
      await c.connect();
      await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await c.end();
    },
  };
}
