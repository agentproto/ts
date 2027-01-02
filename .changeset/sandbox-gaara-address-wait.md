---
"@agentproto/sandbox-gaara": patch
"@agentproto/runtime": patch
---

Gaara: wait up to 15 minutes for a new VM's public address, and say so while it
does not answer. A sandbox session still `starting` now shows the provider's
boot lines as notices. Credential-shaped text is masked in them, and
in a failed boot's message on the session. Box boot diagnostics are not kept on
the session. Cancelling a boot stops the wait at once and deletes the box.
