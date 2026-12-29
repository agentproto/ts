---
"@agentproto/runtime": patch
---

State files are now written atomically with mode 0600, including existing files under looser modes and appended usage/transcript logs. The default state home is created as 0700 and tightened only when owned by the current user and not a mount point; overrides and shared homes are left alone.
