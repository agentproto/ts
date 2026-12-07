---
"@agentproto/runtime": minor
"@agentproto/conversation": patch
---

The daemon hosts conversations between agents. The juror host is generalised into a seat host (`createSeatHost`): a juror is now one case of a seat, and every seat starts read-only, with no daemon tool, no skill, the workspace rules not injected, and a temporary directory that holds only its own package; a Claude seat routed through OpenRouter is refused. New tools `conversation_open`, `conversation_turn` and `conversation_close` (step by step: the caller can replace or withdraw a reply before it enters the thread, and take over a participant) and `conversation_run`, `conversation_status` and `conversation_cancel` (in one go), on the same file journal as the jury, with resume after a daemon restart. `@agentproto/conversation` gains a neutral example and a contract clarification (the `moderator` floor rule, the `floor` argument of `conversation_run`), and a participant id is now 1 to 64 characters of letters, digits, `_`, `.` and `-` (no separator, no dot-only name), because a host derives a directory from it.
