---
"@agentproto/cli": patch
---

`agentproto serve` stops when the disk holding its code or its workspace goes away (an external volume that drops and comes back), instead of holding its port without ever answering. It writes one `[disk-watch] disk lost` line and exits with code 75, so launchd or systemd starts a fresh daemon. If the workspace's volume is not mounted yet at boot, the daemon waits for it, checking every 2 seconds at first and every minute at most.
