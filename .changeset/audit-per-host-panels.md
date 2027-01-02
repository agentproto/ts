---
"@agentproto/catalog-sync": minor
---

`catalog-sync audit-endpoints` answers the question publishing a price panel
raises: is what we shipped still what the router charges?

- Compares each route's committed per-host rows against the live public panel,
  host by host keyed on the routing tag, and flags a move past a factor (2x by
  default) OR a relative change (20 %), plus a host that published no price and
  bills one now.
- Ages the panels it compares, from the ledger they are stamped in — the same
  `endpointsAsOf` dates the catalog surfaces print — and reports the routes past
  `--max-age-days`. A panel with no date is reported as unknown, never as fresh.
  Per-host ledgers from another sync are not read here: their dates stay visible
  through `endpointsAsOf`, and ageing panels this command never compares would
  mix scopes.
- Never mistakes a check it could not make for a clean one: a 200 with no
  readable host, a route with no published priced host, a half-read panel and a
  missing age ledger are each named in the report (and in `--json`), with the
  row counts that make the blind spot visible.
- Exits 1 when a price moved or a panel went stale, 2 when the run was
  incomplete, 0 when everything it could check is clean — a scheduled job can
  tell "we are fine" from "we could not tell". `--json` for machines.
- Ships the `ledger` directory with the package: the age half reads it at
  runtime, so a published copy can age panels instead of finding nothing.
