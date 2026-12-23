---
"@agentproto/runtime": patch
---

The `[child-done]` and `[child-blocked]` notices a parent receives now carry whole sentences instead of text cut mid-word at 240 characters. When the first line is too long, the notice keeps the whole sentences that fit, and cuts at a word boundary with an ellipsis only when the first sentence alone is too long. A sentence ends at `.`, `!` or `?` followed by white space, so a file name or a version number is never split, and a bare markdown heading or fence line is skipped when a sentence follows.

The `[child-done]` summary also now comes from the final assistant message of the turn. The `lastMessage` of the `session:turn-end` event used to be every text of the turn glued together with no separator, so the notice showed the oldest text instead of the last one.
