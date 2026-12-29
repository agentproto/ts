---
"@agentproto/runtime": patch
---

Stop obsolete service owners when an app is reinstalled or resynced without services. During boot, clean up owners of uninstalled apps only when the installed-app registry can establish their absence.
