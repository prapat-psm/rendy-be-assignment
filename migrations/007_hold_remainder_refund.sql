-- BE-3: the provider's own Refund object for the uncaptured part of a partly captured hold is recorded as
-- HOLD_REMAINDER_REFUND (known, but no money: HOLD_RELEASED already has it), not as REFUND.
--
-- NOT VALID: the new check only widens the old one, so every existing row already satisfies it and the table scan is
-- skipped (ledger_entries is append-only and large; the scan would hold its lock while every webhook waits). New rows
-- are checked as usual. Not reversible while HOLD_REMAINDER_REFUND rows exist.
ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_kind_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_kind_check
  CHECK (kind IN ('PAYMENT', 'HOLD_PLACED', 'HOLD_CAPTURED', 'HOLD_RELEASED', 'REFUND', 'REFUND_REVERSED', 'HOLD_REMAINDER_REFUND')) NOT VALID;
