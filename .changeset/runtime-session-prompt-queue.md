---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the prompt queue and messaging types and helpers (`QueuedPrompt`, `EnqueuePromptResult`, prompt tickets, `previewPrompt`, `promptOriginLabel`, inbox and dedupe bounds, `migratePendingChildNotices`, `pendingPromptViews`) out of `sessions.ts` into `session-prompt-queue.ts`. The public names stay re-exported from `sessions.ts`.
