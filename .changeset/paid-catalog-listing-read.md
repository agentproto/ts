---
"@agentproto/runtime": minor
---

Experimental: `app_catalog` reports paid catalogs. A paid entry carries `entitlement` and `releasedAt`. A showcase (a listing with no package) is listed after every installable entry, with `installable: false` and no `source`, and is left out when its app is already listed. Each source that announces public `keys` or a `latestCoveredUrl` gets one `{ sources }` block next to its own `catalogUrl` (keys are never merged across sources nor repeated on an entry). The output is unchanged when no source announces a paid field. `CatalogDocument.entries` (what `buildCatalogDocument` returns) now also holds showcases, within this experimental paid-catalog format. The row building moved out of `apps/tools.ts` into `apps/catalog-listing.ts`.
