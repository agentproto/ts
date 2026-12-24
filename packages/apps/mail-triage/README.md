# Mail Triage

Files low-value mail by rule, and leaves everything else where it is.

This folder is an app in folder form: install it with `app_install {dir}`.
It ships no mailbox address, no sender, no connection name. The mailbox
comes from the installation's settings.

## Migration

This folder form keeps the app id `@agentproto/mail-triage` and the agent id
`@agentproto/triager` on purpose: installing it replaces the earlier
`defineApp` form in place. That earlier form and its `./mail-triage` export
will be removed in a later change.

## Principles

- **Rules are data.** Families of mail, a guard, an order and a cap live in
  `rules.json` and `settings.json` in the app data directory. The starting
  content (`.agentproto/seed/`) is neutral and is copied once, never
  overwritten.
- **One composer.** `lib/rules.mjs` builds every query: the family query,
  plus the guard, with the cap and the order. The `mailtriage.rules.get`
  tool serves it, so a screen and an agent see the same queries.
- **The guard always applies.** Starred and important mail, and anything on
  the never-file list, is excluded from every family query, including
  senders added to a family.
- **File, never read.** The default action is a label plus leaving the
  inbox. Nothing is marked read and nothing is deleted by default.
- **A family can be switched off** without losing its query.
- **Agreement is configuration.** A tool declares a proposed level in its
  `TOOL.md`; the rule in force is read from the shared tool-mode
  configuration. Nothing in this app hard-codes who approves what.

## Recommended agreement levels

These are recommendations for the operator, not rules the app enforces.
`mailtriage.rules.get`, `mailtriage.run.open`, `mailtriage.run.record` and
`mailtriage.run.list` are bundled. The other `mailtriage.*` tools below are
planned, not shipped yet.

- `mailtriage.rules.get` (read): no agreement needed.
- `mailtriage.rules.set` (write): proposed `auto`; it is the operator's own
  screen editing the operator's own rules.
- `mailtriage.rules.propose` (write): proposed `auto`; it only leaves a
  suggestion that the operator accepts or declines.
- `mailtriage.run.open` and `mailtriage.run.record` (write): proposed
  `auto`; they only keep the report of a pass inside the app data.
- `mailtriage.run.list` (read): no agreement needed.
- `mailtriage.reply.record` (write): proposed `auto`; it only notes that a
  reply was handled.
- Mailbox triage apply (filing mail): recommend `auto` once the rules have
  been reviewed, because filing is reversible; deleting or marking read
  deserves a human.
- Creating a draft: recommend `auto`; a draft is not sent.
- Approving a send: recommend a human every time.

## Layout

- `.agentproto/APP.md`, `DATA.md`: identity and data dictionary.
- `.agentproto/seed/`: starting `rules.json` and `settings.json`.
- `.agentproto/tools/`, `.agentproto/drivers/`: the `mailtriage.rules.get`
  contract and its `cli` driver, which passes `AGENTPROTO_APP_DATA_DIR`.
- `lib/rules.mjs`, `scripts/rules-get.mjs`: the composer and its entry point.
- `lib/runs.mjs`, `scripts/run-open.mjs`, `run-record.mjs`, `runs-list.mjs`:
  the report of each pass (`runs/`, `waiting.json`), the day, week and month
  totals and the health of the triage. A started pass with no report after
  `stale_after_min` reads as failed. Not-measured values are `null`, never 0.

An agent names these tools by their exposed MCP name: `mailtriage_run_open`,
`mailtriage_run_record`, `mailtriage_run_list`.
