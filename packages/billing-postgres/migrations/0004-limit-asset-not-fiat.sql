-- AIP-74 O8 as amended: no account limit line on a fiat asset (a value, unlimited or a removal).
-- Fiat form = exactly three letters A-Z (rule 22, a test of form; XXX and unlisted codes are fiat).
-- The store normalises the asset (prefix removed, upper case) and refuses before writing; this
-- CHECK is the same test at the table. A new migration: 0003 is already merged.
ALTER TABLE billing.account_limit
  ADD CONSTRAINT account_limit_asset_not_fiat CHECK (asset !~ '^[A-Z]{3}$');

INSERT INTO billing.schema_version (version, name) VALUES (4, '0004-limit-asset-not-fiat.sql');
