-- Cap settlement: a reservation counts an estimate, then is settled at the real cost or released.
-- state: 'reserved' (counted at the estimate), 'settled' (the real cost; also every row admitted outright),
-- 'released' (counted at 0, the call did not happen). A settled row keeps its admission time: the real cost
-- sits where the reservation sat in the window.
ALTER TABLE billing.cap_usage
  ADD COLUMN state text NOT NULL DEFAULT 'settled';
ALTER TABLE billing.cap_usage
  ADD CONSTRAINT cap_usage_state_form CHECK (state IN ('reserved', 'settled', 'released'));

INSERT INTO billing.schema_version (version, name) VALUES (7, '0007-cap-settlement.sql');
