---
"@agentproto/runtime": patch
---

Three follow-ups on `capability_discover`, all from review:

- `next` interpolated the first meaningful word of the query as a capability id, so a plain-language request like "prepare a reply to everyone" suggested `capability: "prepare"`. The query is reused only when it already has the shape the bundle store enforces (lowercase kebab-case); otherwise the suggestion names `<capability>`, since a sentence is not an id.
- A test now asserts that the skill findings obey the caller's visibility: a `write`-class skill is absent from the findings of a caller that never opted in, the same catalogue serves it as soon as the caller lists `skill.<id>`, and a deny grant on `skill.<id>` hides it again.
- The `discovery` family doc's `returns` now names `query`, `label`, `matchedOn` and `mountsEveryImport`, which it omitted.
