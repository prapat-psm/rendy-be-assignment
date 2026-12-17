-- BE-5. The bill's own "no more charges" mark. Payment writes it while holding the booking row FOR UPDATE, in the same
-- transaction in which it reads charges_total to price a settlement. addBillEntry holds the same row and checks this
-- table, so every entry either committed before the settlement read the bill (and is priced) or sees the closure.
CREATE TABLE bill_closures (
  booking_id     text PRIMARY KEY REFERENCES bookings (id),
  -- Written in the same transaction as the settlement row, hence deferred.
  settlement_id  text NOT NULL REFERENCES settlements (id) DEFERRABLE INITIALLY DEFERRED,
  -- What the bill was when the settlement priced it, for the record. The bill may go down afterwards: read the current
  -- total from bill_summary, never from this column.
  priced_total   bigint NOT NULL,
  closed_at      timestamptz NOT NULL
);

-- Settlements that already finished closed their bill when they started. A FAILED or EXECUTING one is left open, as it
-- was before this migration: the lender can still correct the bill, and the next Settle prices it and closes it.
INSERT INTO bill_closures (booking_id, settlement_id, priced_total, closed_at)
SELECT s.booking_id, s.id, coalesce((s.plan->>'chargesTotal')::bigint, 0), s.created_at
  FROM settlements s
 WHERE s.status IN ('COMPLETED', 'COMPLETED_BALANCE_DUE')
ON CONFLICT (booking_id) DO NOTHING;

-- When a settlement last entered EXECUTING (a retry after FAILED starts it again). The hourly job reports one that has
-- been EXECUTING too long as stuck; created_at is the first attempt, so it cannot tell.
ALTER TABLE settlements ADD COLUMN executing_since timestamptz;
