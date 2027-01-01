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
- Exits 1 on a breach so a scheduled job can open an issue; an unreachable
  route is reported as unchecked, not as a price move. `--json` for machines.
