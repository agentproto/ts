CREATE TABLE billing.account_row (
  account_id text PRIMARY KEY
);

CREATE TABLE billing.journal_entry (
  account_id text NOT NULL REFERENCES billing.account_row (account_id),
  seq bigint NOT NULL,
  id text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (account_id, seq),
  UNIQUE (account_id, id)
);
CREATE INDEX journal_entry_key_idx ON billing.journal_entry (account_id, (payload->>'correlationId'), seq);

CREATE TABLE billing.lot (
  account_id text NOT NULL REFERENCES billing.account_row (account_id),
  lot_id text NOT NULL,
  asset text NOT NULL,
  partition_id text NOT NULL,
  restriction jsonb NOT NULL,
  original bigint NOT NULL,
  remaining bigint NOT NULL,
  reserved bigint NOT NULL DEFAULT 0,
  floor bigint,
  floor_set boolean NOT NULL,
  expires_at bigint,
  peg_at_grant double precision,
  source_event_id text NOT NULL,
  created_at bigint NOT NULL,
  created_seq bigint NOT NULL,
  PRIMARY KEY (account_id, lot_id),
  CHECK (remaining <= original),
  CHECK (remaining >= floor),
  CHECK (reserved >= 0),
  CHECK (reserved <= remaining - floor)
);

CREATE TABLE billing.open_reservation (
  account_id text NOT NULL REFERENCES billing.account_row (account_id),
  hold_id text NOT NULL,
  occurred_at bigint NOT NULL,
  PRIMARY KEY (account_id, hold_id)
);
CREATE INDEX open_reservation_age_idx ON billing.open_reservation (occurred_at, account_id, hold_id);

INSERT INTO billing.schema_version (version, name) VALUES (1, '0001-journal.sql');
