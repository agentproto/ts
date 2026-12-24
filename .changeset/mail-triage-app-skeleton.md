---
"@agentproto/apps": minor
---

Adds a folder-form `mail-triage` app to the package (`app_install {dir}`), version 0.3.0. Its triage rules are data in the app data directory, seeded from neutral starting rules (three families, a short guard, a never-file list, an order and a cap, with no address or sender). `lib/rules.mjs` composes every query (family query, guard, cap, order, switched-off families, added senders) and the bundled `mailtriage.rules.get` tool serves it through a `cli` driver that receives `AGENTPROTO_APP_DATA_DIR`. The package `files` now include `mail-triage`. The existing `./mail-triage` export is unchanged.

The folder form keeps the app id `@agentproto/mail-triage` and the agent id `@agentproto/triager` on purpose: installing it replaces the earlier `defineApp` form in place. That form and its `./mail-triage` export will be removed in a later change.
