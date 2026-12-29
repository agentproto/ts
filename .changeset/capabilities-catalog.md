---
"@agentproto/runtime": minor
---

Add the read-only `capabilities_catalog` MCP tool and its HTTP twin `GET /capabilities/catalog`: one shared builder projects workflow definitions, MCP imports/discovered servers as items, bundles, the daemon MCP status (real registered-tool count, mode/config, remote status without token, in-memory session observations) and skills, isolating failures per block. `capabilities_inventory` is projected from the same builder with its exact shape preserved.
