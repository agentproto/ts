---
"@agentproto/runtime": patch
---

An app that needs a newer agentproto (`requires.agentproto`) is now refused in the same way when one of its sessions is resumed, restarted, continued or handed off as when it is started. The session stays as it was, and it resumes once agentproto is updated.
