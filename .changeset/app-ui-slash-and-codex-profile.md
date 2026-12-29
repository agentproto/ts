---
"@agentproto/runtime": patch
---

`model: auto` now sees a Codex auth profile: when a profile is bound to a Codex login (`--source codex`), the harness choice uses that profile instead of looking for a login in the daemon's own home, which fails when the two differ. A browser that opens `/apps/<id>/ui` without the closing slash is redirected to `ui/`, so the built page finds its `./assets/` files instead of showing a blank page.

A workflow step whose agent says `model: auto` now runs on the first harness connected on the machine, as `app_run` does, instead of failing with "has no harness".
