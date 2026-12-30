---
"@agentproto/runtime": minor
---

Accepting a policy's commit is the owner's: `policy_ack` and `POST /policies/:id/ack` take the operator proof or a paired device by default, and so does attaching a policy with `commit.requireHumanAck: false` (chained `next` rules included). Agent sessions are refused. `agentproto policy ack` and `policy attach --no-ack` on the daemon's machine work as before. The help of `approvals.linkAnswerBots` now says those bots' links also serve approval cards. A call the daemon makes itself (a scheduled job, a routine, a resumed run) carries no proof and is now refused for the answering acts. An app's key no longer stands for the operator when answering, even where those acts were opened explicitly.
