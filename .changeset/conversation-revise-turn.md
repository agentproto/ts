---
"@agentproto/conversation": minor
"@agentproto/runtime": minor
---

Step by step, the caller can now ask a participant to rewrite its proposed reply: `conversation_turn { action: "revise", proposalId, instruction }` asks the same participant, in the same session, to redo it following the instruction. The original is journalled `retracted` (`revised`) and a new proposal is left to accept; if the rewrite fails the original stays pending. Revisions per turn are bounded (`maxRevisions` on `conversation_open`, default 3; `revision-limit` / `revision-failed` error codes).
