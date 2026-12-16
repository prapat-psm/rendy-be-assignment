-- BE-5. The bill's own "no more charges" mark. Payment writes it while holding the booking row FOR UPDATE, in the same
-- transaction in which it reads charges_total to price a settlement. addBillEntry holds the same row and checks this
-- table, so every entry either committed before the settlement read the bill (and is priced) or sees the closure.
CREATE TABLE bill_closures (
  booking_id     text PRIMARY KEY REFERENCES bookings (id),
  settlement_id  text NOT NULL,
  -- The bill when it closed, for the record. Payment prices from bill_summary, not from this column.
  charges_total  bigint NOT NULL,
  closed_at      timestamptz NOT NULL
);

-- Settlements that already exist closed their bill when they started.
INSERT INTO bill_closures (booking_id, settlement_id, charges_total, closed_at)
SELECT s.booking_id, s.id, coalesce((s.plan->>'chargesTotal')::bigint, 0), s.created_at
  FROM settlements s
ON CONFLICT (booking_id) DO NOTHING;
