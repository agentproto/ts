---
"@agentproto/runtime": minor
"@agentproto/app": minor
"@agentproto/cli": minor
---

Add `app_install_plan`: lists everything installing an app would install (the app, the apps it requires and those they require, in install order, each with its version, pinned source and catalog), plus what is already installed, what is optional and every problem that makes the plan not installable,. Nothing is installed. A new extension point lets a check refuse an app before anything is installed. `app_catalog` entries now carry `dependencies`. `app pack --entry` now refuses a malformed `requires.apps` entry with the manifest loader's own message instead of leaving it out of `dependencies`; `@agentproto/app` exports `parseRequiredApps`.
