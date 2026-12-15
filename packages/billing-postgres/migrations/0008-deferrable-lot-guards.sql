-- Make the lot bounds guards deferrable so a commit that is net-valid but
-- passes through a transient intermediate state (e.g. burn then release of the
-- same reserved amount) is accepted, matching the in-memory reference and the
-- hold engine. The guards still run, but at transaction commit on the final row
-- state, so an actually-overdrawn commit is still refused.
--
-- Postgres CHECK constraints cannot be deferred; enforce the same bounds as a
-- DEFERRABLE INITIALLY DEFERRED constraint trigger instead.

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = billing.lot::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) IN (
        'CHECK ((remaining <= original))',
        'CHECK ((remaining >= floor))',
        'CHECK ((reserved >= 0))',
        'CHECK ((reserved <= (remaining - floor)))'
      )
  LOOP
    EXECUTE format('ALTER TABLE billing.lot DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

-- Keep non-negative reserved as an immediate CHECK (no transient negative reserved is valid).
ALTER TABLE billing.lot
  ADD CONSTRAINT lot_reserved_non_negative CHECK (reserved >= 0);

CREATE OR REPLACE FUNCTION billing.lot_bounds_check() RETURNS trigger AS $$
BEGIN
  IF NEW.remaining > NEW.original THEN
    RAISE EXCEPTION 'lot bounds violated: remaining > original' USING ERRCODE = '23514', CONSTRAINT = 'lot_remaining_le_original';
  END IF;
  IF NEW.floor IS NOT NULL AND NEW.remaining < NEW.floor THEN
    RAISE EXCEPTION 'lot bounds violated: remaining < floor' USING ERRCODE = '23514', CONSTRAINT = 'lot_remaining_ge_floor';
  END IF;
  IF NEW.floor IS NOT NULL AND NEW.reserved > NEW.remaining - NEW.floor THEN
    RAISE EXCEPTION 'lot bounds violated: reserved exceeds spendable' USING ERRCODE = '23514', CONSTRAINT = 'lot_reserved_le_spendable';
  END IF;
  IF NEW.floor IS NULL AND NEW.reserved > NEW.remaining THEN
    RAISE EXCEPTION 'lot bounds violated: reserved exceeds remaining' USING ERRCODE = '23514', CONSTRAINT = 'lot_reserved_le_spendable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS lot_bounds_check ON billing.lot;
CREATE CONSTRAINT TRIGGER lot_bounds_check
  AFTER INSERT OR UPDATE ON billing.lot
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION billing.lot_bounds_check();

INSERT INTO billing.schema_version (version, name) VALUES (8, '0008-deferrable-lot-guards.sql');
