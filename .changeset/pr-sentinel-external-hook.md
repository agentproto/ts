---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

External sessions (a Claude Desktop chat or a plain `claude` CLI running the `agentproto hook pr-stamp` hook) now get the PR sentinel auto-link: the hook records the PR they opened on the daemon through a new `POST /sessions/:id/opened-prs` route, which arms the same `sentinel.autoWatchPrs` watch a daemon-spawned session gets. The touch and opened-prs route handlers moved to `packages/runtime/src/http/external-session-routes.ts`, keeping `http-server.ts` under its freeze baseline.
