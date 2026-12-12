---
"@agentproto/apps": minor
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Rename the official session-chat app to `@agentproto/session-chat` ("Control Center") with a transition that keeps `@agentik/session-chat` accepted. A small `RENAMED_APPS` table (old id to new id, with `canonicalAppId`, `appIdAliases`, `isSameApp`, `resolveInstalledAppId`) is exported by `@agentproto/apps` and re-exported by the runtime. `/apps/<either id>/ui` (and its assets, manifest, icons and tool-call route) serve the installed app whichever id it is installed under, and an AIP-53 link token minted for one id is accepted for the other, and for nothing wider. The "is the Control Center installed" checks (remote phone link, agent_start launch card, builtin panel, onboarding, VS Code) accept both ids. Catalog entries gain an optional `replaces` (one id or a list): `app_updates` offers the entry to an app installed under a replaced id (the update carries `replacedBy`), `app_catalog` lists the field, and `catalog verify` checks it.
