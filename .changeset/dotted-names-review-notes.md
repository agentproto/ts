---
"@agentproto/runtime": patch
---

Follow-up to the resolution of tool names written with dots. Each gateway now widens deny grants with its own apps, for the sessions it owns, instead of one process-wide hook that the last gateway overwrote. A session no gateway owns (gone, or still starting) is refused with the apps of every installed gateway, the safe side, and a gateway that is gone gives the grants back as written. The memory of printed warnings is bounded. A `*` deny on a prefix follows the rule of a deny list (no warning when it covers several exposed tools, a warning when it covers none) and still refuses every tool it covers. The dotted opt-in warning reads the credential's session and a caller still starting, as the lists do, and the note for a step outside a launcher's tool lists resolves dotted names like the mount does.
