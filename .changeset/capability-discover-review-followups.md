---
"@agentproto/runtime": minor
---

Review follow-ups on `capability_discover`:

- `next` interpolated the first meaningful word of the query as a capability id, so a plain-language request like "prepare a reply to everyone" suggested `capability: "prepare"`. The query is reused only when it already has the shape the bundle store enforces (lowercase kebab-case); otherwise the suggestion names `<capability>`, and the sentence around it no longer implies the request is a declared capability name.
- The capability-id shape is now exported once, as `CAPABILITY_ID_PATTERN` from the bundle store, and `capability_discover` imports it instead of copying the regex — the suggestion cannot drift from what `bundle_update` accepts. `bundles.ts` backs the public `@agentproto/runtime/bundles` subpath, so that new export is public API and the bump is `minor`, not `patch`.
- A test asserts that the skill findings obey the calling session: a `write`-class skill is absent from the findings of an anonymous caller, appears once the session's `exposedToolOptIn` lists `skill.<id>`, and disappears again when a deny grant on `skill.<id>` wins. The assertions go through the tool with a caller row, so a regression in forwarding the opt-ins or the deny grants to the catalogue is caught.
- The `discovery` family doc's `returns` now names `query`, `label`, `matchedOn` and `mountsEveryImport`, which it omitted.
