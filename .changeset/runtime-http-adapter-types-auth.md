---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the pluggable adapter contract types (`AgentAdapterResolver`, `AdapterListEntry`, `AdapterCapabilitiesLister`, `AgentAdapterInstaller`, `CatalogModelsLister`, …) out of `http-server.ts` into `http-adapter-types.ts`, and the bearer auth options and helpers (`AuthOptions`, `AuthSource`, `bearerTokenMatches`, `bearerFromHeader`) into `http-auth.ts`. All names stay re-exported from `http-server.ts`.
