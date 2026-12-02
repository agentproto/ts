---
# The data dictionary (AIP-53). One line per TOP-LEVEL entry of the app's
# durable data plane. `durability` is durable | cache | secret.
# `secret` entries are never returned to an agent by `app_data_read`.
entries:
  - { path: example, durability: durable }
---

# __APP_NAME__ — data plane

The app owns a durable, app-scoped store reached from the UI and the
`__APP_SLUG__-agent` agent via `app_data_read` / `app_data_write` /
`app_data_list`. Keys are path-safe strings; values are JSON. The run-state
ledger (written by the runner into the daemon's state dir,
`~/.agentproto/app-state/<appId>/events.jsonl`) sits alongside this plane
and is READ-ONLY to agents and the UI — never hand-edit it.

## Entries

Add one `entries` row per top-level key the app actually persists. A write
to a top-level entry missing from `entries` is logged (`enforce: warn`, the
default) or refused (`enforce: strict`, set it in the `data` block of
`APP.md`). Keep the prose below true: the `entries` header is the machine
contract, the rest documents it for authors and operators.

| Entry | Shape | Written by |
| --- | --- | --- |
| `example` | `unknown` — replace with the app's first real record shape | agent / UI |
