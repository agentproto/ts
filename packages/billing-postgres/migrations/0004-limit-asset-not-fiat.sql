-- AIP-74 O8 as amended: no account limit line on a fiat asset (a value, unlimited or a removal).
-- Fiat form = exactly three letters A-Z (rule 22, a test of form; XXX and unlisted codes are fiat).
-- The store normalises the asset (prefix removed, upper case) and refuses before writing; this
-- CHECK is the same test at the table. A new migration: 0003 is already merged.
--
-- ADD CONSTRAINT validates the rows already there. A database that holds a line on a fiat asset
-- (written under 0003) makes this migration FAIL, and applyMigrations rolls everything back
-- (schema_version stays at 3). That is deliberate: NOT VALID would let the table keep fiat lines
-- while the contract says a fiat asset has no history. The history is append only, so clean it
-- by hand (ALTER TABLE ... DISABLE TRIGGER account_limit_no_rewrite, DELETE the fiat lines,
-- ENABLE TRIGGER) or recreate the development database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM billing.account_limit WHERE asset ~ '^[A-Z]{3}$') THEN
    RAISE EXCEPTION 'account_limit holds a line on a fiat asset: clean it first (DISABLE TRIGGER, DELETE, ENABLE TRIGGER) or recreate the dev database';
  END IF;
END $$;

ALTER TABLE billing.account_limit
  ADD CONSTRAINT account_limit_asset_not_fiat CHECK (asset !~ '^[A-Z]{3}$');

INSERT INTO billing.schema_version (version, name) VALUES (4, '0004-limit-asset-not-fiat.sql');
