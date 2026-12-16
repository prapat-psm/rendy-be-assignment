CREATE TABLE bookings (
  id                text PRIMARY KEY,
  listing_id        text NOT NULL REFERENCES listings (id),
  renter_id         text NOT NULL,
  lender_id         text NOT NULL,
  start_date        date NOT NULL,
  end_date          date NOT NULL,
  deposit_amount    integer NOT NULL CHECK (deposit_amount >= 0),
  settlement_status text NOT NULL DEFAULT 'OPEN' CHECK (settlement_status IN ('OPEN', 'SETTLED')),
  settlement_id     text,
  settled_at        timestamptz,
  created_at        timestamptz NOT NULL,
  CHECK (end_date >= start_date)
);

CREATE INDEX bookings_listing_idx ON bookings (listing_id, start_date);

-- A booking has no status column: its phase is read from its activities (modules/booking/lifecycle.ts).
CREATE TABLE booking_activities (
  id          bigserial PRIMARY KEY,
  booking_id  text NOT NULL REFERENCES bookings (id),
  type        text NOT NULL,
  actor_id    text NOT NULL,
  actor_role  text NOT NULL CHECK (actor_role IN ('RENTER', 'LENDER', 'SYSTEM')),
  note        text,
  created_at  timestamptz NOT NULL
);

CREATE INDEX booking_activities_booking_idx ON booking_activities (booking_id, id);
