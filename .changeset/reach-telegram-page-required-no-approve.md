---
"@agentproto/reach-telegram": patch
---

A Telegram approval that must be reviewed on the approval page
(`presentation: "webview"`, or files the chat does not receive) no longer gets
an Approve / Refuse button when no page address is configured: the chat shows a
notice to open the page, and the request stays pending for another channel.
The full-text fallback offers a decision only when the whole request reached the
chat: a fragment that failed to send, or text left out by the message cap,
leaves the last message without Approve / Refuse and says so.
