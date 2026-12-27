---
"@agentproto/app": minor
---

AIP-53 1.6.0: module slots and modules, the declarations.

`@agentproto/app` reads, validates and writes the two declarations: `moduleSlots` on a host (places, each with a slot version, a JSON Schema for the descriptor and roles) and `moduleOf` on a module (which slot it fills, the descriptor and which of its own `exposes` entries answers each role). Both are closed objects checked by `defineApp` without I/O and by the loader, which also refuses a bundle that lacks a slot `schema` or a `descriptor` file. `AppModuleSlotRole.access` omitted on a tool role resolves to `read` and `required` omitted resolves to `false`; read them with `moduleRoleAccess` and `moduleRoleRequired`.
