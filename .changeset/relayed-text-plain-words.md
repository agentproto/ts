---
"@agentproto/runtime": patch
---

Relayed text (message bodies, structured data, sender labels and follow digest excerpts) is rendered as plain words: an at-sign reference in it no longer attaches a file on the receiving side. E-mail addresses are unchanged, and stored messages keep the original text.

Text from messaging contacts is handled the same way. What a proven person types is left as written.

Behaviour change: an `@path` written by one session to another no longer attaches the file by itself.
