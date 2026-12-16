-- BE-3: the provider's own Refund object for the uncaptured part of a partly captured hold is recorded as
-- HOLD_REMAINDER_REFUND (known, but no money: HOLD_RELEASED already has it), not as REFUND.
ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_kind_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_kind_check
  CHECK (kind IN ('PAYMENT', 'HOLD_PLACED', 'HOLD_CAPTURED', 'HOLD_RELEASED', 'REFUND', 'REFUND_REVERSED', 'HOLD_REMAINDER_REFUND'));
