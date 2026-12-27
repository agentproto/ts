---
"@agentproto/runtime": minor
---

Capability bundles can say what they provide. `Bundle` gains an optional `provides` array of `{ capability, access }` — one entry per capability, `access` one of `read`, `write` or `approve` (the AIP-53 classes) — and `bundle_create` / `bundle_update` / `POST /bundles` / `PUT /bundles/:id` accept it. It is metadata: no tool is gated on it, and the bundle's `toolFilters` still decide what an agent can call. `bundle_list({ capability })` and `GET /bundles?capability=` keep only the bundles that declare that capability, at any access level, so a caller finds the bundle that serves a need instead of guessing ids; a blank capability matches nothing, and a bundle that declares none never matches. The same capability twice in one bundle is refused. The field is optional in the schema, so a `bundles.json` written before it existed still loads.
