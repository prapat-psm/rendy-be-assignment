CREATE TABLE listings (
  id            text PRIMARY KEY,
  lender_id     text NOT NULL,
  title         text NOT NULL,
  description   text NOT NULL DEFAULT '',
  category      text NOT NULL,
  price_per_day integer NOT NULL CHECK (price_per_day > 0),
  shipping_fee  integer NOT NULL DEFAULT 0 CHECK (shipping_fee >= 0),
  deposit       integer NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL
);

CREATE INDEX listings_category_idx ON listings (category) WHERE active;
