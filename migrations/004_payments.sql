-- One row per provider PaymentIntent we created.
CREATE TABLE payment_charges (
  id          text PRIMARY KEY,
  booking_id  text NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('RENT', 'DEPOSIT', 'BALANCE')),
  intent_id   text NOT NULL UNIQUE,
  amount      integer NOT NULL CHECK (amount > 0),
  -- Projection of the provider status; status_at is the provider event time in whole seconds.
  status      text NOT NULL,
  status_at   bigint,
  request_id  text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL
);

CREATE INDEX payment_charges_booking_idx ON payment_charges (booking_id);

-- Money facts, append-only. One row per (kind, provider object).
CREATE TABLE ledger_entries (
  id            bigserial PRIMARY KEY,
  booking_id    text NOT NULL,
  intent_id     text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('PAYMENT', 'HOLD_PLACED', 'HOLD_CAPTURED', 'HOLD_RELEASED', 'REFUND', 'REFUND_REVERSED')),
  object_id     text NOT NULL,
  amount        integer NOT NULL CHECK (amount > 0),
  platform_fee  integer NOT NULL DEFAULT 0 CHECK (platform_fee >= 0),
  occurred_at   timestamptz NOT NULL,
  UNIQUE (kind, object_id)
);

CREATE INDEX ledger_entries_booking_idx ON ledger_entries (booking_id, id);
CREATE INDEX ledger_entries_intent_idx ON ledger_entries (intent_id);

CREATE TABLE provider_events (
  event_id      text PRIMARY KEY,
  type          text NOT NULL,
  processed_at  timestamptz NOT NULL
);

-- Refunds made outside the app (provider dashboard). Ops reviews these.
CREATE TABLE outside_refunds (
  refund_id   text PRIMARY KEY,
  booking_id  text NOT NULL,
  intent_id   text NOT NULL,
  amount      integer NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE settlements (
  id          text PRIMARY KEY,
  booking_id  text NOT NULL UNIQUE,
  status      text NOT NULL CHECK (status IN ('EXECUTING', 'COMPLETED', 'COMPLETED_BALANCE_DUE', 'FAILED')),
  plan        jsonb NOT NULL,
  outcome     jsonb,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL,
  closed_at   timestamptz
);
