CREATE TABLE outbox (
  id            bigserial PRIMARY KEY,
  message_id    text NOT NULL UNIQUE,
  topic         text NOT NULL,
  key           text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL,
  published_at  timestamptz
);

CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Consumers record the bus messages they have handled (the bus delivers at least once).
CREATE TABLE processed_messages (
  consumer      text NOT NULL,
  message_id    text NOT NULL,
  processed_at  timestamptz NOT NULL,
  PRIMARY KEY (consumer, message_id)
);

CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  user_id     text NOT NULL,
  booking_id  text NOT NULL,
  kind        text NOT NULL,
  body        text NOT NULL,
  created_at  timestamptz NOT NULL
);
