---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the bracketed-paste helpers, `hasVisiblePaint`, ANSI stripping and the heuristic clarifying-question detector out of `sessions.ts` into `session-terminal-output.ts` (re-exported from `sessions.ts`).
