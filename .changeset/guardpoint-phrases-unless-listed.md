---
"@agentproto/guardpoint": minor
---

Add two pattern directives. `#! require-phrases: <fact>` matches a sentence whose folded words contain, contiguously and in order, the word sequence of one string-array fact entry, and feeds the same signals as `#! require-words`. `#! unless-listed: <fact>` exposes `form.<stem>.unlisted` when a pattern occurrence is not covered by a string-array fact. Existing packs keep the same digest and verdicts.
