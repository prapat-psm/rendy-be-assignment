-- BE-3: the provider's own Refund object for the uncaptured part of a partly captured hold is recorded as
-- HOLD_REMAINDER_REFUND (known, but no money: HOLD_RELEASED already has it), not as REFUND.
--
-- 007, not 006: BE-5 adds 006_bill_closures.sql; the two touch different tables, so either order is fine.
-- The old check is the inline CHECK from 004_payments.sql; its name is the one Postgres generated, so it is looked up
-- rather than assumed. Dropping and adding a constraint takes an ACCESS EXCLUSIVE lock on ledger_entries until this
-- migration commits: short, but webhooks writing the ledger wait for it. NOT VALID skips the full-table scan while that
-- lock is held (every existing row satisfies the wider check anyway); 008 validates it under a lighter lock.
--
-- Rollback: code without HOLD_REMAINDER_REFUND cannot read or write these rows. Roll back by deploying the old code only
-- after re-adding the old check, and only while no HOLD_REMAINDER_REFUND row exists; otherwise roll forward.
DO $$
DECLARE target_name text;
BEGIN
  SELECT conname INTO target_name FROM pg_constraint
   WHERE conrelid = 'ledger_entries'::regclass AND contype = 'c'
     AND conname = 'ledger_entries_kind_check' AND pg_get_constraintdef(oid) LIKE '%HOLD_PLACED%';
  IF target_name IS NULL THEN
    SELECT conname INTO STRICT target_name FROM pg_constraint
     WHERE conrelid = 'ledger_entries'::regclass AND contype = 'c'
       AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'ledger_entries'::regclass AND attname = 'kind')]
       AND pg_get_constraintdef(oid) LIKE '%HOLD_PLACED%';
  END IF;
  EXECUTE format('ALTER TABLE ledger_entries DROP CONSTRAINT %I', target_name);
END $$;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_kind_check
  CHECK (kind IN ('PAYMENT', 'HOLD_PLACED', 'HOLD_CAPTURED', 'HOLD_RELEASED', 'REFUND', 'REFUND_REVERSED', 'HOLD_REMAINDER_REFUND')) NOT VALID;
