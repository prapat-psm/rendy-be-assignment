import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestEnv, type TestDeps } from '../src/dev/scenario';

let deps: TestDeps;
let close: () => Promise<void>;
beforeAll(async () => ({ deps, close } = await createTestEnv()));
afterAll(() => close());

it('the ledger kind check accepts HOLD_REMAINDER_REFUND, is validated, and is the only kind check', async () => {
  const { rows } = await deps.pool.query<{ conname: string; convalidated: boolean; def: string }>(
    `SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'ledger_entries'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%'`,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.def).toContain('HOLD_REMAINDER_REFUND');
  expect(rows[0]!.convalidated).toBe(true);
});
