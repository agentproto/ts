---
"@agentproto/cli": patch
---

`agentproto serve` boot banner now shows the real bind address, labels an unauthenticated loopback bind `open — loopback only`, highlights a non-loopback bind without a token as red `EXPOSED`, reports the resolved `defaults.identity.sessionTokens` identity mode, and is rendered by the extracted boot-banner utility.
