---
"@agentproto/apps": minor
"@agentproto/cli": minor
"@agentproto/runtime": major
"agentproto-vscode": minor
---

Move Ops Panel, Repo Maintenance and Session Steward out of `@agentproto/apps`
into the private `agentproto/agentproto-apps` source repo, and remove the
duplicate builtin App Store.

- `@agentproto/apps` no longer exports `ops-panel`, `store` or `store/panel`,
  and no longer bundles the repo-maintenance / session-steward app dirs.
- `agentproto maintain` and `agentproto steward` resolve the installed app
  directory from the daemon registry (`app_list`). They never auto-install,
  re-point a record, or fall back to a bundled copy; a missing app is an
  accurate install-required error.
- `@agentproto/runtime` drops the builtin `@agentproto/store` panel and its
  tool/resource/catalog entries. `GET /store` and the retired
  `/apps/@agentproto/store/ui` path redirect to the installed
  `@agentproto/app-store`; when it is absent they serve a minimal
  install-required page. Nothing is auto-installed.
- `agentproto-vscode`'s `agentproto.openStore` opens the installed App Store
  panel and names the catalog entry when it is absent.
