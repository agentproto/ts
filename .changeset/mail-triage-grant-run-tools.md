---
"@agentproto/apps": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Mail Triage grants its own pass-report tools (`mailtriage_run_open`, `mailtriage_run_record`) to its agents through `requires.apps`, so an `app_run` session can see them and the triager can record its pass.

The triager now names the six mailbox tools filing needs and never files billing, payment, account or API-key alerts; the starting rules gain a guard term for them. Existing installs keep their own `rules.json`: add the guard term there by hand.

The install planner and the catalog entry builder no longer treat an optional `requires.apps` entry that names the app itself as a dependency (it is a grant to the app's own agents): `app_install_plan` accepts such an app, and a packed catalog entry does not list the app as depending on itself. A non-optional self entry is still a cycle.
