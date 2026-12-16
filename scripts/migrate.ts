import { runMigrations } from '../src/infra/db/migrate';
import { createPool } from '../src/infra/db/pool';

const pool = createPool();
try {
  const applied = await runMigrations(pool);
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'nothing to apply');
} finally {
  await pool.end();
}
