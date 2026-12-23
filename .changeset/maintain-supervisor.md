---
"@agentproto/runtime": minor
---

`maintain_run` nests its reviewer sessions under one session: the `supervisorSessionId` input, else the calling session, else the live root session whose operator label is the new config key `maintain.supervisor`.
