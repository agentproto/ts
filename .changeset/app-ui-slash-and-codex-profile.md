---
"@agentproto/runtime": patch
---

`model: auto` now sees a Codex auth profile: when a profile is bound to a Codex login (`--source codex`), `app_run` uses that profile instead of looking for a login in the daemon's own home, which fails when the two differ. A browser tab that opens `/apps/<id>/ui` without the closing slash is redirected to `ui/`, so the built page finds its `./assets/` files instead of showing a blank page.
