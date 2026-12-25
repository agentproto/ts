---
"@agentproto/harness": minor
"@agentproto/cli": patch
---

App sessions no longer receive the user's shared toolchain and credential files. An app's agent now runs from its installed package: when that package is missing, the session is refused with the `agentproto install` command to run. **Behavior change for apps that use git, gh or npm:** git no longer sees the user's global settings, so a commit needs an author set by the app, and a push, a `gh` command or a private npm package that relied on the user's login fails. Sessions the user starts are not affected. `agentproto install` now replaces an agent installed in another version than the one it runs. An agent package that gives one file two command names, as OpenCode does, is now recognised when it is installed.
