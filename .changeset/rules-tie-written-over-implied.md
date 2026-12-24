---
"@agentproto/runtime": patch
---

Rule resolution: at the same strictness, an answer written in the rules now wins over the implied default (`ask` when nothing names the call). Before, a launcher's written `ask` was lost to the implied `ask` of a sub-agent that had a layer of its own, and an unsealed `ask` was lost to the implied `ask` of the sealed copy. Between two written answers the nearest still wins.
