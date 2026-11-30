-- R8 (AIP-74 O7/O8/O11/O12, AIP-49 A-UNIT): the overdraft limit of an account, per asset.
-- Append only: a change is a new row, never an update. The current limit is the row
-- with the highest seq. Tri-state: unlimited = true means no bound (null), otherwise
-- amount is the bound (0 = prepaid). No row at all = the host's fallback (undefined).
CREATE TABLE billing.account_limit (
  account_id text NOT NULL REFERENCES billing.account_row (account_id),
  asset text NOT NULL,
  seq bigint NOT NULL,
  unlimited boolean NOT NULL,
  amount bigint,
  set_at bigint NOT NULL,
  set_by text NOT NULL,
  reason text,
  PRIMARY KEY (account_id, asset, seq),
  CHECK (seq >= 1),
  CHECK ((unlimited AND amount IS NULL) OR (NOT unlimited AND amount IS NOT NULL AND amount >= 0))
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
