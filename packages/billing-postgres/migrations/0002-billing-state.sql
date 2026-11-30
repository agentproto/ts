CREATE TABLE billing.period (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  offer_id text NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX period_account_idx ON billing.period (account_id, offer_id);
CREATE INDEX period_offer_idx ON billing.period (offer_id);

CREATE TABLE billing.access_grant (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX access_account_idx ON billing.access_grant (account_id);

CREATE TABLE billing.payment (
  movement text PRIMARY KEY,
  account_id text NOT NULL
);

CREATE TABLE billing.deferred_fact (
  payment_movement text NOT NULL,
  fact_type text NOT NULL,
  movement text NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (payment_movement, fact_type, movement, status)
);

CREATE TABLE billing.cap_entry (
  key text PRIMARY KEY,
  account_id text NOT NULL,
  category_id text NOT NULL,
  at bigint NOT NULL,
  credits double precision NOT NULL,
  provider_cost double precision NOT NULL
);
CREATE INDEX cap_account_window_idx ON billing.cap_entry (account_id, at);
CREATE INDEX cap_platform_window_idx ON billing.cap_entry (at);

CREATE TABLE billing.processed_notification (
  source text NOT NULL,
  id text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, id)
);

INSERT INTO billing.schema_version (version, name) VALUES (2, '0002-billing-state.sql');
