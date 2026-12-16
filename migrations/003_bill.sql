CREATE TABLE bill_entries (
  id          bigserial PRIMARY KEY,
  booking_id  text NOT NULL REFERENCES bookings (id),
  kind        text NOT NULL CHECK (kind IN ('RENT', 'SHIPPING', 'DAMAGE', 'ADJUSTMENT')),
  amount      integer NOT NULL,
  note        text,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE INDEX bill_entries_booking_idx ON bill_entries (booking_id);

-- What other modules read. Payment prices a settlement from charges_total.
CREATE VIEW bill_summary AS
SELECT booking_id,
       sum(amount)::bigint AS charges_total,
       count(*)::int       AS entry_count,
       max(id)             AS last_entry_id
FROM bill_entries
GROUP BY booking_id;
