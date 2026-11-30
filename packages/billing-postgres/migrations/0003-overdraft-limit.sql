-- R8 (AIP-74 O7/O8/O11/O12, AIP-49 A-UNIT): the account tier of the overdraft limit, per asset,
-- and its history. Same shape and checks as the limit_change table of AIP-74, with a seq in place of
-- the changed_at key (two changes may share a millisecond). Append only: a change is a new row,
-- never an update; the current state is the row with the highest seq.
--   unlimited = true             the word "unlimited" (no bound), amount is NULL
--   unlimited = false, amount n  the bound n (0 = prepaid)
--   unlimited = false, NULL      the tier is removed: the walk continues to the next tier
-- The asset is stored normalised (rule 22): the store does it, the table cannot.
-- No row at all is the same absence as a removal. NULL is never "unlimited".
CREATE TABLE billing.account_limit (
  account_id text NOT NULL REFERENCES billing.account_row (account_id),
  asset text NOT NULL,
  seq bigint NOT NULL,
  amount bigint,
  unlimited boolean NOT NULL DEFAULT false,
  set_at bigint NOT NULL,
  set_by text NOT NULL,
  reason text,
  PRIMARY KEY (account_id, asset, seq),
  CONSTRAINT account_limit_seq_positive CHECK (seq >= 1),
  CONSTRAINT account_limit_unlimited_has_no_amount CHECK (NOT unlimited OR amount IS NULL),
  CONSTRAINT account_limit_amount_range CHECK (amount IS NULL OR amount BETWEEN 0 AND 9007199254740991)
);

-- Append only is enforced at the database, in layers. The real protection is the privileges:
-- the application role gets SELECT and INSERT on this table only, never UPDATE, DELETE or
-- TRUNCATE, and does not own it. It also needs SELECT, INSERT and UPDATE on account_row,
-- whose row lock the store takes with SELECT ... FOR UPDATE, and USAGE on the schema.
-- REVOKE FROM PUBLIC below only neutralises what a role would inherit through PUBLIC (for
-- example from ALTER DEFAULT PRIVILEGES ... TO PUBLIC). The trigger is a last guard, refusing
-- a rewrite by a role that holds the privilege, the owner included; it is not a barrier
-- against the owner or a superuser, who can drop it.
REVOKE UPDATE, DELETE, TRUNCATE ON billing.account_limit FROM PUBLIC;

CREATE FUNCTION billing.account_limit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'account_limit is append only' USING ERRCODE = 'integrity_constraint_violation';
END $$;

CREATE TRIGGER account_limit_no_rewrite
  BEFORE UPDATE OR DELETE ON billing.account_limit
  FOR EACH ROW EXECUTE FUNCTION billing.account_limit_append_only();
CREATE TRIGGER account_limit_no_truncate
  BEFORE TRUNCATE ON billing.account_limit
  FOR EACH STATEMENT EXECUTE FUNCTION billing.account_limit_append_only();

INSERT INTO billing.schema_version (version, name) VALUES (3, '0003-overdraft-limit.sql');
