---
"@agentproto/runtime": patch
---

Stop obsolete service owners when an app drops its last service and is reinstalled, resynced, or reconciled at boot. During boot, clean up owners of uninstalled apps only when the installed-app registry can establish their absence.
