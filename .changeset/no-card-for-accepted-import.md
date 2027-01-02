---
"@agentproto/runtime": patch
---

A server the daemon accepted once starts again without asking, as long as its identity holds.

An import accepted by the daemon (its own `POST /mcps/imports`, or the first record taken at boot) used to be recognised
only by the digest of the connection it resolved to. Two things moved that digest while the server itself had not changed:
a secret rotated under the same reference (the resolved value entered the digest), and the two ways the same entry is read
(an import snapshot versus a live read). The owner then got a card for a server he had already accepted, unchanged.

Each acceptance now also records which import it was made for and the server identity that import holds
(`server-identity.ts`, HMAC under a key of this installation). A start is covered when that identity recomputes both from
the entry as it is now and from the connection being started: a rotated secret leaves it unchanged because a reference
enters the identity as itself, while a changed command, argument, folder or reference does not. An entry no acceptance
names, an entry removed from the store, and an unknown identity all keep the card, and the digest path stays as it was for
existing records — no file migration.
