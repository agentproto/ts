---
"@agentproto/runtime": patch
---

A catalog source read over https is now read over https all the way: a redirect to an address that is not https is not followed. The source is then treated as unreachable, with a warning, and its last good copy is used. A source that is http to begin with (a local server) behaves as before.
