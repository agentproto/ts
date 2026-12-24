---
# Data dictionary (AIP-53): one line per top-level entry of the app's data
# plane. The starting content of `rules.json` and `settings.json` is copied
# from `.agentproto/seed/` on first initialization and never overwritten.
entries:
  - { path: rules.json, durability: durable }
  - { path: settings.json, durability: durable }
---

# Mail Triage data plane

| Entry | Shape | Written by |
| --- | --- | --- |
| `rules.json` | `{ version, order[], guard{terms[]}, never_file[], families[] }` | the operator |
| `settings.json` | `{ caps{default,overrides{}}, stale_after_min, connection, mailbox }` | the operator |

## `rules.json`

- `families[]`: `{ id, name, query, action, enabled, label_name?, added_senders[] }`.
  `query` is kept exactly as written; nothing reinterprets it.
  `added_senders` are addresses appended to the family query as extra matches.
- `order`: family ids, first to last. A family missing from `order` runs after
  the listed ones, in file order.
- `guard.terms`: query terms added to every family query.
- `never_file`: query terms that are excluded from every family query (the
  composer negates each one). Mail matching them is never filed.

## `settings.json`

- `caps.default`: the most mails one family may file in one pass.
  `caps.overrides` maps a family id to its own cap.
- `stale_after_min`: minutes after which a started pass without a record
  counts as failed.
- `connection`, `mailbox`: filled in on the installation; empty in the seed.
