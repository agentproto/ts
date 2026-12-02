---
"@agentproto/pairing": minor
---

Persist a pending pairing so the pair page can resume after a reload

Add `PendingPairingRecord` and a `PendingPairingStore` (memory and a dedicated
IndexedDB database, separate from the credential store). The credential built
from the offer handshake can now be stored before the operator confirms it, so
a reload, a discarded tab or a killed webview no longer strands a half-made
pairing. This grants no access: the daemon still refuses every request on a
pending pairing (`pairing_pending`) until it is confirmed, and the record is
promoted to a real credential only once a reconnect channel has opened.
