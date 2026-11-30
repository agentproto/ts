-- A-CAP (AIP-74 clause 11, CAP4): the cap counters, one row per action key, and the guard rows that
-- serialize the atomic admission. DDL of the spec (annex C). admitted_at is the clock given to the
-- admission (stored from epoch milliseconds, never now()); credits and provider_cost are exact numerics.
-- 0002 created an older cap_entry table that nothing reads any more; it is left in place.
CREATE TABLE billing.cap_usage (
  action_key text PRIMARY KEY,
  request_hash text NOT NULL,
  acting_account_id text NOT NULL,
  category_id text NOT NULL,
  admitted_at timestamptz NOT NULL,
  credits numeric NOT NULL,
  provider_cost numeric NOT NULL,
  CONSTRAINT cap_usage_request_hash_form CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT cap_usage_credits_not_negative CHECK (credits >= 0),
  CONSTRAINT cap_usage_provider_cost_not_negative CHECK (provider_cost >= 0)
);
CREATE INDEX cap_usage_account_window_idx ON billing.cap_usage (acting_account_id, admitted_at);
CREATE INDEX cap_usage_window_idx ON billing.cap_usage (admitted_at);

-- One row per shared scope ("platform", "account:<id>"): an admission locks the rows of its scopes in
-- a fixed order (FOR UPDATE), reads the totals, checks the thresholds and inserts its row before
-- releasing them, so every writer that affects a total takes part (CAP4).
CREATE TABLE billing.cap_guard (
  scope text PRIMARY KEY
);

INSERT INTO billing.schema_version (version, name) VALUES (5, '0005-cap-usage.sql');
