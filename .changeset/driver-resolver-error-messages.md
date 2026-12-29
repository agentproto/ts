---
"@agentproto/driver": patch
---

Resolver failures now name the driver and why it was rejected. A pinned driver that cannot be used says whether it was not among the candidates or the phase and reason that filtered it; a call with no route names the tool and each rejected driver with its phase and reason, using policy or region wording when those filters caused the failure. Error codes and the `rejected` list are unchanged.
