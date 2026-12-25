---
# Data dictionary (AIP-53): one line per top-level entry of the app's data
# plane. The starting content of `rules.json` and `settings.json` is copied
# from `.agentproto/seed/` on first initialization and never overwritten.
entries:
  - { path: rules.json, durability: durable }
  - { path: settings.json, durability: durable }
  - { path: runs, durability: durable }
  - { path: waiting.json, durability: durable }
  - { path: rules-log.json, durability: durable }
  - { path: rules-pending.json, durability: durable }
---

# Mail Triage data plane

| Entry | Shape | Written by |
| --- | --- | --- |
| `rules.json` | `{ version, order[], guard{terms[]}, never_file[], families[] }` | the operator |
| `settings.json` | `{ caps{default,overrides{}}, stale_after_min, connection, mailbox, connections_url }` | the operator, and `mailtriage.settings.set` (the Settings page) |
| `runs/<id>.json` | one pass: `{ id, started_at, finished_at, status, source, reached_mailbox, run_ref, families[], waiting[], errors[], drafts_created, replies_sent }`; once undone also `undone_at` and `undone_families[{ id, restored }]` | `mailtriage.run.open`, `mailtriage.run.record`, `mailtriage.run.undo.record` |
| `runs/index.json` | `{ version, runs[] }`, one summary line per pass, newest first; each line also keeps `by_family[{ id, filed, remaining, held_by_guard, truncated }]` and `undone_at` | the same tools |
| `rules-log.json` | planned, not yet written or read by any tool: `{ version, entries[{ date, kind, note }] }`, the log of changes to the rules | none yet |
| `rules-pending.json` | planned, not yet written or read by any tool: `{ version, items[{ id, text, created_at, source }] }`, proposed changes waiting for an answer | none yet |
| `waiting.json` | `{ updated_at, run_id, items[] }`, the waiting list of the latest recorded pass | `mailtriage.run.record` |

## `rules.json`

- `families[]`: `{ id, name, query, action, enabled, label_name?, label_id?, guard?, added_senders[] }`.
  `query` is kept exactly as written; nothing reinterprets it.
  `added_senders` are addresses appended to the family query as extra matches.
- `guard` (optional, default `true`): when `false`, the family query runs
  without the `guard.terms`. The `never_file` exclusions still apply, so mail
  matching them is never filed, and the cap still applies. Meant for automatic
  senders only. `mailtriage.rules.get` reports `guard_applied: true` only for
  an enabled family whose query carries the full guard.
- `label_id` (optional): the id of an existing label in the mailbox.
  Surrounding spaces are trimmed; `null` or a missing value means unset, and
  `mailtriage.rules.get` returns it as `null`.
- `order`: family ids, first to last. A family missing from `order` runs after
  the listed ones, in file order.
- `guard.terms`: query terms added to every family query, except a family that
  sets `guard: false`.
- `never_file`: query terms that are excluded from every family query (the
  composer negates each one). Mail matching them is never filed.

## `settings.json`

- `caps.default`: the most mails one family may file in one pass.
  `caps.overrides` maps a family id to its own cap.
- `stale_after_min`: minutes after which a started pass without a record
  counts as failed.
- `connection`, `mailbox`: filled in on the installation; empty in the seed.
- `connections_url`: address of the host page where connections and their
  rights are managed (an `http(s)://` address, or a path on the host such as
  `/something`). Empty in the seed; while empty the screen shows an
  instruction and no link.

## `runs/`

- `status` is `started`, `succeeded`, `failed` or `undone`; `source` is
  `pass` or `imported`. A pass left `started` for longer than
  `stale_after_min` is read as `failed` without rewriting its file, and a
  report recorded later replaces that failure.
- `families[]`: `{ id, action, candidates, filed, remaining, held_by_guard,
  truncated, filed_mails[{ id, from, subject }] }`. A count that was not
  measured is `null`, never 0. When `reached_mailbox` is false every count is
  `null`: the pass measured nothing.
- `waiting[]`: `{ id, from, subject, reason, received_at?, thread_id? }`. `errors[]`:
  `{ message, family, retried }`. `run_ref` is an optional execution or
  session id, used to link to it.
- Totals (day, week, month) are summed from the index: filed, marked read,
  moved to the trash, drafts created, replies sent. "Marked read" and "trash"
  count the filed mails of families whose action is `mark_read` or `trash`.

## `waiting.json`

Replaced by each recorded pass that reached the mailbox and carried a
waiting list; left alone otherwise.

## `rules-log.json`

Planned, not yet written or read by any tool. The intended shape:
`{ version, entries[] }`, where each entry is `{ date, kind, note }`: `date`
is an ISO 8601 timestamp, `kind` a short word for the type of change (for
example `edit`, `accepted`, `declined`), `note` one sentence saying what
changed. The log only grows: entries are appended and never edited or
removed.

## `rules-pending.json`

Planned, not yet written or read by any tool. The intended shape:
`{ version, items[] }`, where each item is `{ id, text, created_at, source }`:
a proposed change to the rules, written in plain words, that nothing applies
until the user answers. `id` is unique in the file, `created_at` an ISO 8601
timestamp, `source` who proposed it (an agent or a screen). Accepting or
declining an item removes it from this file; the outcome is recorded in
`rules-log.json`.
