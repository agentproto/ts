import type { CatalogModelsQuery } from "../catalog-models.js"

/**
 * Build the `GET /catalog/models` query from its search params.
 *
 * Kept out of `http-server.ts` because that file is frozen at its current size
 * (`scripts/runtime-freeze-baseline.json`): the route keeps reading the URL and
 * writing the response, the mapping from `?harness=&vendor=&route=&…` to the
 * runtime's query object lives here.
 *
 * `?harness=` is canonical and `?adapter=` its deprecated alias (both map to
 * `adapter`, the field the runtime kept for compatibility). `?providers=true`
 * adds the per-hosting-provider rows and the date that panel last changed; off
 * by default.
 */
export function catalogModelsQuery(qs: URLSearchParams): CatalogModelsQuery {
  const harness = qs.get("harness") || qs.get("adapter")
  const runnableOnly = qs.get("runnableOnly")
  const vendor = qs.get("vendor")
  const route = qs.get("route")
  return {
    ...(harness ? { adapter: harness } : {}),
    ...(vendor ? { vendor } : {}),
    ...(route ? { route } : {}),
    ...(runnableOnly === "true" ? { runnableOnly: true } : {}),
    ...(qs.get("providers") === "true" ? { providers: true } : {}),
  }
}
