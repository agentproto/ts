---
"@agentproto/runtime": patch
---

`agent_start` with `resumeSessionId` and no `cwd` now starts in the folder of the session it resumes, instead of the parent's folder or the active workspace. An explicit `cwd` still wins. When the original folder no longer exists or cannot be read, the call fails with `resume_cwd_missing`, naming the folder, instead of starting somewhere else.
