---
"@agentproto/runtime": minor
---

A built-in panel that must be served on its own origin can now declare the exact GET paths it reads on its own host, and the daemon's edge serves those and nothing else there. A panel of that kind is no longer counted as an isolated app by the checks that close "when in doubt" (a manifest that cannot be read, a routine whose owner is not known yet, `device_offer` for every app), which only look at the apps the operator lists; a setting that cannot be read still closes everything. The routine registrar's lookups no longer rely on `this`.
