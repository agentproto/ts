---
"@agentproto/harness": minor
"@agentproto/cli": patch
---

App sessions no longer receive the user's shared toolchain and credential files. An app's agent now runs from its installed package: when that package is missing, the session is refused with the `agentproto install` command to run (on Windows, where no confinement exists, it still starts through `npx`). **Behavior change for apps that use git, gh or npm:** git no longer sees the user's global settings, so a commit needs an author set by the app, and a push, a `gh` command or a private npm package that relied on the user's login fails. Sessions the user starts are not affected. `agentproto install` now looks for the exact npm package an agent runs, as an app does: another version, or a copy from another installer, no longer counts as installed, and an agent whose command does not answer is installed again. It now fails when the package is still missing, or the command still silent, once the steps have run. An agent package that gives one file two command names, as OpenCode does, is now recognised when it is installed. The agentproto state directory stays closed to an app's session when it is a link to another place.
