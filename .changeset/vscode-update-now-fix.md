---
"agentproto-vscode": patch
---

Fix the "Update now" flow: the workspace update runs one `&&`-chained line with absolute paths derived from the daemon's entry (no more `git -C projects/...` relative path, and no restart after a failed pull); the daemon's live version is re-read before showing the prompt and on click, so a stale release-check cache no longer shows a false notification; the npm update verifies the restarted daemon reports the new version and surfaces the real error otherwise.
