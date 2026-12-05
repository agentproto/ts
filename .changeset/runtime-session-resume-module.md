---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the in-place resume eligibility and restart-policy helpers and types (`isResumable`, `canResume`, `isProviderBoxSession`, `MAX_RESUME_ATTEMPTS`, `ResumeDisabledError`, `RestartPolicy`, `SANDBOX_GONE_DEFAULT_RESTART_POLICY`, the eager resume and retirement outcome types) out of `sessions.ts` into `session-resume.ts`. The public names stay re-exported from `sessions.ts`.
