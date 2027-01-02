---
"@agentproto/catalog-sync": minor
---

`catalog-sync audit-endpoints` answers the question publishing a price panel
raises: is what we shipped still what the router charges?

- Compares each route's committed per-host rows against the live public panel,
  host by host keyed on the routing tag, and flags a move past a factor (2x by
  default) OR a relative change (20 %), plus a host that published no price and
  bills one now.
- Ages every panel from the `fetched-at` ledgers — the same `endpointsAsOf`
  dates the catalog surfaces print — and reports those past `--max-age-days`.
  A panel with no date is reported as unknown, never as fresh.
- Never mistakes a check it could not make for a clean one: a 200 with no
  readable host, a route with no published priced host, a half-read panel and a
  missing age ledger are each named in the report (and in `--json`), with the
  row counts that make the blind spot visible. Only the ledger the compared
  panels are stamped in makes a run incomplete; a per-host ledger from another
  sync is read when present and reported when not.
- Exits 1 when a price moved or a panel went stale, 2 when the run was
  incomplete, 0 when everything it could check is clean — a scheduled job can
  tell "we are fine" from "we could not tell". `--json` for machines.
- Ships the `ledger` directory with the package: the age half reads it at
  runtime, so a published copy can age panels instead of finding nothing.
