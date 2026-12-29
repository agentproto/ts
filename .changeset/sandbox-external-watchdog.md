---
"@agentproto/sandbox-e2b": minor
"@agentproto/cli": minor
---

`agentproto sandbox watch <id>`: an external watchdog for an e2b box. It measures the box from outside, declares it down after three bad measurements, announces it through a configurable notify command (never tied to a channel), cold-restarts it (pause, `onResume: reboot`, in-box startup command; one restart per cooldown), and announces it back only once health passes and the history is present. A failed restart is announced with what was tried. Deliberate pauses, restores and activations (a time-limited hold; a marker file in the running box also works), a sleeping or offline watcher host, and an unreachable provider API never count as a box failure; undelivered notices are retried until delivered.
