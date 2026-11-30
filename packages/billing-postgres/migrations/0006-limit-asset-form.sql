-- AIP-74 rule 22 as amended (agentproto#216): an asset ref is stored normalised, with no prefix, in
-- ASCII upper case, and must match ^[A-Z0-9][A-Z0-9_]{1,79}$ (a full match). The store normalises and
-- refuses before writing; this CHECK is the same test at the table. Its name sorts before
-- account_limit_asset_not_fiat (0004), so a ref that fails the pattern is reported by this CHECK and
-- not by the fiat one.
--
-- ADD CONSTRAINT validates the rows already there. A database that holds a line whose asset is not in
-- the stored form (lower case, a prefix, a non-ASCII character), written under 0003 or 0004, makes
-- this migration FAIL and applyMigrations rolls everything back (schema_version stays at 5). That is
-- deliberate: NOT VALID would let the table keep refs the contract says it never holds. The history is
-- append only, so clean it by hand (ALTER TABLE ... DISABLE TRIGGER account_limit_no_rewrite, fix or
-- DELETE the lines, ENABLE TRIGGER) or recreate the development database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM billing.account_limit WHERE asset !~ '^[A-Z0-9][A-Z0-9_]{1,79}$') THEN
    RAISE EXCEPTION 'account_limit holds a line whose asset is not a normalised ref: clean it first (DISABLE TRIGGER, fix or DELETE, ENABLE TRIGGER) or recreate the dev database';
  END IF;
END $$;

ALTER TABLE billing.account_limit
  ADD CONSTRAINT account_limit_asset_form CHECK (asset ~ '^[A-Z0-9][A-Z0-9_]{1,79}$');

INSERT INTO billing.schema_version (version, name) VALUES (6, '0006-limit-asset-form.sql');
