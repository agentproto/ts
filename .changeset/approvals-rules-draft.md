---
"@agentproto/runtime": patch
---

The daemon can prepare a draft of a change to the sealed rules from a gesture (always allow, always refuse, hand it to someone, or remove a named rule), without writing anything. The gesture is built into a block with the reader the gate uses; the draft keeps the block, the difference with the sealed rules, the hashes of the seal and of the configuration copy it starts from, and what the real gate says for an agent and a tool before and after, or why the change alters nothing for them. A draft is kept in memory for ten minutes, one per reader, and refuses to be made on rules that cannot be read, a vanished seal, a write left half done, or rules in the configuration nobody sealed. Nothing is served yet.
