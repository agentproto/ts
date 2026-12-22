---
"@agentproto/runtime": minor
---

Add `GET /sessions/:id/prs`, returning the live GitHub state of every pull request a session opened: number, url, title, draft flag, state (`open` / `merged` / `closed`), base and head branch names, mergeable state, review decision, CI checks (name, status, conclusion and total) and changed files (path, additions, deletions, capped at 100 with `total` and `truncated`). The daemon reads GitHub through its labelled `gh` runner with one GraphQL call per PR, caches the page per session for 30 s (sharing one in-flight fetch), and answers `partial: true` with a `reason` when GitHub is unreachable. The route uses the same session gate as `GET /sessions/:id/browsers` (daemon bearer or a link token whose `sessionId` claim is `:id`).
