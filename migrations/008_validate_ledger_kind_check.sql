-- BE-3: validates the check added NOT VALID in 007. Runs in its own transaction, so the scan holds only a
-- SHARE UPDATE EXCLUSIVE lock: inserts and updates on ledger_entries continue while it runs.
ALTER TABLE ledger_entries VALIDATE CONSTRAINT ledger_entries_kind_check;
