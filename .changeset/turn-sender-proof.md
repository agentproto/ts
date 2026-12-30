---
"@agentproto/runtime": patch
"@agentproto/sentinel": patch
"@agentproto/transcript-fixtures": patch
"agentproto-vscode": patch
---

A turn or message received over HTTP or MCP is attributed to the human only on a proven request: an operator or paired-device proof, or a session link obtained with the owner key. A session token attests the sending session; anything else is shown as unknown origin (new `unknown` relation and prompt source), and does not count as the operator where an operator is required. A message or prompt from a human established by device or account says so (`via`) in the envelope the agent reads and on the recorded prompt. A tool call made for a job is attributed to the session that created it, else unknown. Content blocks, a session prompting itself, and text that starts with `/` without being an advertised command carry the sender envelope. `via` is for display only and changes no permission decision. `POST /sessions/:id/messages` applies the session ACL to a token-proven sender. The VS Code extension presents the operator proof on its prompt and MCP calls.
