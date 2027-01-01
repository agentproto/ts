/**
 * Surface pieces for the `catalog_models` tool — its description, its input
 * schema and the compact projection of one route row.
 *
 * They live here, not inline in `agent-tools.ts`, because `packages/runtime/src`
 * is frozen at the top level: a flat source file over the line limit may not
 * grow (`scripts/runtime-freeze-baseline.json`), so prose and shapes that only
 * a schema validator reads belong beside their family. The registration itself
 * stays in `agent-tools.ts`, like `harness_capabilities` reads its own
 * description and shape from `tools/harness-capabilities.ts`.
 */

import { pageParamsShape } from "@agentproto/tool"
import { z } from "zod"

import { mcpBool } from "../spawn/agent-start-schema.js"
import type { CatalogRoute } from "../catalog-models.js"

export const CATALOG_MODELS_DESCRIPTION =
  "Read-only vendor/product/route catalog (SPEC §5) — every model this " +
  "host can reach, widened beyond any one adapter's model list via " +
  "OpenRouter/Requesty/HuggingFace routing, with a profile-aware " +
  "`runnable` flag per route. Use before `agent_start` to see what's " +
  "actually spawnable given the auth profiles configured on this host. " +
  "Returns one FLATTENED row per route (vendor/product carried on each), " +
  "COMPACT BY DEFAULT: vendor/product/route/ref/runnable/curated/" +
  "multiModel + the eligibleProfiles/adapterModes/adapters ids so a " +
  "compact-row client can still resolve the billing wallet and serving " +
  "harnesses — pass `full: true` (or `compact: false`) for the " +
  "complete per-route record (pricing, contextWindow, maxOutput, " +
  "eligibleProfiles, adapterModes, adapters, baseUrl). " +
  "Pass `providers: true` to add, per route, the hosting providers that " +
  "serve it with their own prices (`endpoints[]`) and `endpointsAsOf`, the " +
  "date that panel was last observed to change — the answer to \"who " +
  "serves this model, and at what price\". Generic: every source that " +
  "publishes per-host rates fills the same rows, and a route with none " +
  "simply omits them."

export const catalogModelsSchema = z.object({
  harness: z.string().optional().describe("Keep only routes reachable via this harness slug."),
  adapter: z
    .string()
    .optional()
    .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
  vendor: z.string().optional().describe("Keep only this vendor's entry."),
  route: z.string().optional().describe("Keep only routes with this route id."),
  runnableOnly: mcpBool.optional().describe("Drop every route with runnable:false."),
  providers: mcpBool
    .optional()
    .describe(
      "Attach each route's per-hosting-provider rows (`endpoints`) and the date that " +
        "panel was last observed to change (`endpointsAsOf`). Off by default — a router " +
        "route can carry a dozen hosts.",
    ),
  ...pageParamsShape,
})

export type CatalogModelsInput = z.infer<typeof catalogModelsSchema>

/** One flattened catalog row: the route plus the vendor/product it belongs to. */
export type CatalogRouteRow = { vendor: string; product: string } & CatalogRoute

/**
 * The COMPACT projection `catalog_models` serves by default: routing fields and
 * the id lists a picker needs, without pricing or limits. It carries the
 * per-hosting-provider rows only when the join attached them (i.e. the caller
 * asked with `providers: true`), so a default row is unchanged.
 */
export function projectCatalogRoute(e: CatalogRouteRow): Record<string, unknown> {
  return {
    vendor: e.vendor,
    product: e.product,
    route: e.route,
    ref: e.ref,
    runnable: e.runnable,
    curated: e.curated,
    multiModel: e.multiModel,
    // The route-presence ids UI pickers need WITHOUT full rows (the #2143
    // follow-up): a client that pages COMPACT rows can only resolve "which
    // wallet can bill this route" and "which harnesses serve it" when the
    // projection carries these ids. Ids only — profile ids, adapter slugs,
    // mode ids — still budget-safe next to the dropped pricing/baseUrl.
    eligibleProfiles: e.eligibleProfiles,
    adapters: e.adapters,
    adapterModes: e.adapterModes,
    ...(e.endpoints ? { endpoints: e.endpoints, endpointsAsOf: e.endpointsAsOf ?? null } : {}),
  }
}
