import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `agent-tools.ts` (catalog_models, catalog_provider_models),
 * `catalog-diff-tool.ts` (catalog_diff), `docs/cli/verbs/catalog.md` (CLI).
 */
export const catalogToolDoc = defineToolFamilyDoc({
  family: "catalog",
  title: "Model catalog: what can be spawned and what it costs",
  summary:
    "Browse the vendor, product and route catalog with a per-route runnable flag (and, on request, the hosting providers each route publishes), list every model one provider offers, and diff the pricing catalog between two calls.",
  whenToUse: [
    "Find out which models this host can actually spawn given its auth profiles, before `agent_start`.",
    "List everything one provider offers, for a model picker.",
    "See which models appeared, disappeared or changed price since the last check.",
  ],
  workflow: [
    "Call `catalog_models` (optionally with `runnableOnly: true` and a `harness`) to see spawnable routes.",
    "Use `catalog_provider_models` with an `endpoint` to browse one provider beyond the curated set.",
    "Pass the chosen `ref` (route-qualified model) to `agent_start`, or pin it in a profile with `auth_profile_set_models`.",
    "Run `catalog_diff` on a schedule to learn about price and availability changes.",
  ],
  cliCommands: [
    {
      verb: "models",
      command: "agentproto models --json",
      note: "Lists each adapter's models and whether they are runnable. `agentproto catalog build|verify` is unrelated: it builds an app catalog.",
    },
  ],
  seeAlso: ["auth-profile", "harness", "model-list"],
  tools: {
    catalog_models: {
      effect: "read",
      examples: [
        {
          label: "Only the routes this host can run, through one harness",
          args: { harness: "claude-code", runnableOnly: true },
          outcome: "Returns `{ routes }`, one row per route with `vendor`, `product`, `route`, `ref`, `runnable`.",
        },
        {
          label: "Full records for one vendor, 25 at a time",
          args: { vendor: "anthropic", full: true, limit: 25 },
          outcome: "Returns a page with pricing, `contextWindow`, `maxOutput` and `baseUrl`, plus `nextCursor` when more remain.",
        },
        {
          label: "Who serves a router model, and at what price",
          args: { route: "openrouter", providers: true, limit: 10 },
          outcome: "Each route row carries `endpoints[]` (`provider`, `tag`?, `inPer1M`, `outPer1M`, `quantization`?, `available`) and `endpointsAsOf`, the date that panel was last observed to change.",
        },
      ],
      returns: "`routes[].ref` (accepted as a model by spawn tools), `runnable`, `eligibleProfiles` and `adapters`; with `providers: true` also `routes[].endpoints` and `routes[].endpointsAsOf`.",
      pitfalls: [
        "`runnable` depends on the profiles configured on this host, not just on the catalog. A row can be runnable with no `eligibleProfiles`: with `harness` set, that harness logs in by itself or serves the model without a credential.",
        "Rows are compact by default; `full: true` adds pricing and limits. `limit` is capped at 200.",
        "`providers: true` adds the per-hosting-provider rows and their date — a router route can carry a dozen hosts at prices several times apart, so it is off by default. A route whose source publishes none omits both fields; a `null` `endpointsAsOf` means the age is unknown, not that the price is fresh.",
        "It needs a catalog lister wired into the daemon; otherwise it returns an error saying it is not enabled.",
      ],
    },
    catalog_provider_models: {
      effect: "read",
      examples: [
        {
          label: "Everything one provider serves, first page",
          args: { endpoint: "openrouter", limit: 50 },
          outcome: "Returns `{ items, nextCursor }` pages of `id`, `kind`, `label`, `route`.",
        },
      ],
      returns: "`models[].id`, `kind`, `label`, `route`; `full: true` adds pricing and `addedAt`.",
      pitfalls: [
        "An unknown or empty provider returns an empty list, not an error.",
        "It ignores host state: a listed model is not necessarily runnable here; use `catalog_models` for that.",
        "`route` is a synonym of `endpoint` and wins when both are given. Big providers hold thousands of models: page with `limit` and `cursor`.",
      ],
    },
    catalog_diff: {
      effect: "write",
      examples: [
        {
          label: "What changed since the last call",
          args: {},
          outcome: "Returns `{ diff, asOf, previousAsOf? }` where `diff` lists `appeared`, `removed`, `priceChanged`, `freeToPaid` and `paidToFree`.",
        },
      ],
      returns: "`diff` and the `asOf` / `previousAsOf` timestamps.",
      pitfalls: [
        "Every call records the current catalog as the new baseline, so two quick calls show the change only once.",
        "The first call ever reports the whole catalog as `appeared`.",
        "`refresh` is accepted and ignored.",
      ],
    },
  },
})
