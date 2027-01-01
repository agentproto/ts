import { readGhJournal } from "../git/call-journal.js"
import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { collectSubtree } from "../agent-tools.js"
import { discoverMcps } from "../mcp/discovery.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"
import { redactDiscoveredMcps } from "../mcp/discovery/redact.js"
import { listedImports, type ListedImport } from "../mcp/server-identity.js"
import { loadImportedMcps, type ImportedMcpEntry } from "../mcp/imports.js"
import { computeCapabilitiesInventory } from "../capabilities-inventory.js"
import { buildCapabilitiesCatalog } from "../catalog/builder.js"
import { parseWindow, rollupUsage } from "../accounts/usage-rollup.js"
import { sharedEgressMeter } from "../egress-meter.js"
import { collectSessionSnapshots, enrichRollupWithAccountCredits, enrichRollupWithProviderQuota } from "../accounts/usage-rollup-service.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { compactDiscoveredMcp, compactImportedMcpEntry, compactSessionItemWithProvenance } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerInventoryTools(ctx: SessionToolsContext): void {
  const { server, registry, mcpProxy, callerScope, listAgentAdapters, registerPaginatedListTool } = ctx
  // ── usage_rollup ─────────────────────────────────────────────────
  server.tool(
    "usage_rollup",
    "Local-derived, provider-agnostic spend ESTIMATE over a rolling window — " +
      "\"how much did profile X / model Y / harness Z spend in the last 5h / " +
      "7d?\". Aggregated from the durable per-session `usage_snapshot` records " +
      "the daemon writes at every turn-end/exit, NOT the provider's actual " +
      "bill: `basis` is always `\"local-estimate\"`. Cost comes straight from " +
      "the pre-priced snapshots (adapter-reported or catalog-computed) and is " +
      "never re-priced here; tokens for models with no catalog price are " +
      "surfaced separately in `unpricedTokens` (never fabricated as $0). " +
      "The window's prompt-cache split is carried alongside: " +
      "`cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens` on the " +
      "buckets, omitted entirely when no session in the window reports them " +
      "(never zero-filled). Each bucket also carries `speed` — the window's " +
      "measured throughput, summing each session's tokens and wall time before " +
      "dividing (never averaging rates) — with the same `tokensPerSec` rates and " +
      "coverage fields `session_usage` reports; it is omitted for a bucket whose " +
      "sessions were never timed. " +
      "Broken down by profile, model, harness, and session type " +
      "(`local` / `sandbox` / `ci`; the type is derived from persisted " +
      "origin/sandbox fields, never stored as its own field). On the scoped orchestrator " +
      "gateway it is subtree-scoped — a child orchestrator only sees sessions " +
      "it (transitively) spawned.",
    {
      window: z
        .string()
        .min(1)
        .describe(
          "Rolling window: shorthand `<int><s|m|h|d|w>` (e.g. \"5h\", \"7d\", " +
            "\"30m\", \"2w\") or an ISO-8601 duration (e.g. \"P7D\", \"PT5H\", " +
            "\"P1DT12H\"). The window is `[now − duration, now]`.",
        ),
      groupBy: z
        .array(z.enum(["profile", "model", "harness", "type", "day"]))
        .optional()
        .describe(
          "Which breakdowns to return. Omit for all four (profile + model + " +
            "harness + type). `day` adds `byDay`, one entry per UTC calendar day " +
            "that has usage (sparse, ascending) — it is opt-in, never part of the default. " +
            "`total` and the window metadata are always returned.",
        ),
      profileRef: z
        .string()
        .optional()
        .describe("Filter to a single auth profile by its `profileRef`."),
      probe: z
        .boolean()
        .optional()
        .describe(
          "Opt in to a LIVE provider refresh of `byProfile[].remaining`. " +
            "Default false — this read is side-effect-free and reports only " +
            "the last-seen provider value (or omits `remaining` when none is " +
            "known; never fabricated). When true, a best-effort minimal " +
            "metadata call is made per Anthropic OAuth profile to refresh the " +
            "value; that call consumes a sliver of that profile's OWN " +
            "rate-limit budget and never blocks or fails the rollup.",
        ),
      githubEgress: z
        .boolean()
        .optional()
        .describe(
          "Also return `githubEgress`: the daemon's own GitHub CLI calls over " +
            "the same window — `total`, `byBucket`, `top` callers per bucket, and " +
            "per bucket the share the daemon did NOT make (`unattributed`: other " +
            "holders of the token, from the 5-minute `gh api rate_limit` " +
            "reconciliation). Counts are kept 24 h: a longer window is clamped. Counts only; no argument values.",
        ),
    },
    async input => {
      const parsed = parseWindow(input.window)
      if ("error" in parsed) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "invalid_window", message: parsed.error }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): a scoped orchestrator only rolls up sessions in
      // its own subtree. Full list (includeArchived) so an archived ancestor
      // doesn't sever the parent→child graph collectSubtree's BFS walks.
      let onlyIds: Set<string> | undefined
      if (callerScope) {
        onlyIds = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
      }
      const sessions = await collectSessionSnapshots(registry, {
        ...(onlyIds ? { onlyIds } : {}),
        ...(input.profileRef ? { profileRef: input.profileRef } : {}),
        sinceMs: Date.now() - parsed.ms,
      })
      const baseRollup = rollupUsage(sessions, { window: input.window, nowMs: Date.now(),
        ...(input.groupBy?.includes("day") ? { byDay: true } : {}),
      })
      // Best-effort per-provider "remaining quota" enrichment — never fatal:
      // any failure returns the un-enriched rollup unchanged.
      const rollup = await enrichRollupWithProviderQuota(baseRollup, input.window, {
        probe: input.probe ?? false,
      })
      // Best-effort per-provider "account credits" (prepaid balance) enrichment
      // — also never fatal: any failure returns the rollup unchanged. Rides on
      // the same byProfile entries, so it survives the groupBy pruning below.
      const rollupWithCredits = await enrichRollupWithAccountCredits(rollup)
      // Prune the breakdowns not requested; always keep total + window metadata.
      let result: unknown = rollupWithCredits
      if (input.groupBy) {
        const want = new Set(input.groupBy)
        const {
          byProfile: _byProfile,
          byModel: _byModel,
          byHarness: _byHarness,
          byType: _byType,
          byDay: _byDay,
          ...rest
        } = rollupWithCredits
        result = {
          ...rest,
          ...(want.has("profile") ? { byProfile: rollupWithCredits.byProfile } : {}),
          ...(want.has("model") ? { byModel: rollupWithCredits.byModel } : {}),
          ...(want.has("harness") ? { byHarness: rollupWithCredits.byHarness } : {}),
          ...(want.has("type") ? { byType: rollupWithCredits.byType } : {}),
          ...(want.has("day") && rollupWithCredits.byDay ? { byDay: rollupWithCredits.byDay } : {}),
        }
      }
      if (input.githubEgress) {
        result = {
          ...(result as object),
          githubEgress: {
            ...sharedEgressMeter().report("github", parsed.ms),
            // Calls made by sessions' own `gh` (counting shim journal), per session.
            sessionJournal: await readGhJournal(parsed.ms),
          },
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      }
    },
  )

  // ── terminal_sessions_list ──────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern): the
  // pagination/compact/fields concerns + error normalization are the
  // catchErrors()/paginated() transformers' job; the handler keeps only
  // the filters (subtree scoping left hand-rolled, see session_list).
  const terminalSessionsListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "all"])
      .optional()
      .describe(
        "Optional override of the default `terminal` filter. `all` returns every kind."
      ),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
  })
  registerPaginatedListTool<
    z.infer<typeof terminalSessionsListSchema>,
    Omit<SessionDescriptor, "ptyResumeEnv">
  >({
    id: "terminal_sessions_list",
    description:
      "List terminal/PTY sessions tracked by the daemon. Equivalent to `session_list({kind: 'terminal'})`. " +
      "Each entry includes `kind`, `pty`, `status`, age, etc. Use this when you only want " +
      "the terminal subset. COMPACT BY DEFAULT: each entry is session_list's slim " +
      "projection; pass `full: true` (or `compact: false`) for the complete, " +
      "unprojected per-session record. Without `limit`/`cursor` at most 50 rows " +
      "come back; when there are more the reply carries `total`, " +
      "`partial: true` and a `nextCursor`; pass it as `cursor` (with a " +
      "`limit`) for the rest, or filter with `onlyAlive` / `status`.",
    schema: terminalSessionsListSchema,
    body: async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      const kind = input.kind ?? "terminal"
      if (kind !== "all") {
        rows = rows.filter(s => s.kind === kind)
      }
      if (input.status) {
        rows = rows.filter(s => s.status === input.status)
      } else if (input.onlyAlive) {
        rows = rows.filter(
          s => s.status === "running" || s.status === "starting",
        )
      }
      return rows.map(publicSessionDescriptor)
    },
    project: compactSessionItemWithProvenance,
    keyOf: s => s.id,
    itemKey: "sessions",
    // Dead terminals pile up: an unpaged call used to return every row
    // (65k+ chars, over the MCP output cap). Cap it and say so.
    defaultLimit: 50,
  })

  // ── command_list ────────────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern) — see
  // terminal_sessions_list above.
  const commandListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "all"])
      .optional()
      .describe(
        "Optional override of the default `command` filter. `all` returns every kind."
      ),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
  })
  registerPaginatedListTool<
    z.infer<typeof commandListSchema>,
    Omit<SessionDescriptor, "ptyResumeEnv">
  >({
    id: "command_list",
    description:
      "List command sessions tracked by the daemon. Equivalent to `session_list({kind: 'command'})`. " +
      "Each entry includes `kind`, `status`, age, exit code, etc. Use this when you only want " +
      "the command subset. COMPACT BY DEFAULT: each entry is session_list's slim " +
      "projection (stdout/stderr and the rest of the bulky echo stay behind " +
      "`full: true`).",
    schema: commandListSchema,
    body: async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      const kind = input.kind ?? "command"
      if (kind !== "all") {
        rows = rows.filter(s => s.kind === kind)
      }
      if (input.status) {
        rows = rows.filter(s => s.status === input.status)
      } else if (input.onlyAlive) {
        rows = rows.filter(
          s => s.status === "running" || s.status === "starting",
        )
      }
      return rows.map(publicSessionDescriptor)
    },
    project: compactSessionItemWithProvenance,
    keyOf: s => s.id,
    itemKey: "sessions",
  })

  // ── mcp_discovered_list ─────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). The
  // discovered entries are COMPACT by default — env/headers (potentially
  // secret-bearing) and spawn details stay behind `full: true`.
  const mcpDiscoveredListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, DiscoveredMcp>({
    id: "mcp_discovered_list",
    description:
      "Discover MCP servers already configured in the user's other agent " +
      "tooling and editors. Returns the union with source " +
      "attribution so the operator can suggest 'I see you have a chrome-devtools " +
      "MCP set up in claude — want me to use it?' instead of asking the user " +
      "to re-configure. Read-only — does not modify any host's config. " +
      "COMPACT BY DEFAULT: each entry carries id/source/scope/name/type; " +
      "pass `full: true` for the complete entry (command/args/env/headers/url).",
    schema: mcpDiscoveredListSchema,
    body: async () => {
      const mcps = await discoverMcps()
      return redactDiscoveredMcps(mcps)
    },
    project: compactDiscoveredMcp,
    keyOf: m => m.id,
    itemKey: "mcps",
  })

  // ── mcp_imported_list ───────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). Each
  // entry is the compact id/alias/addedAt + snapshot-identity projection;
  // the full snapshot (command/args/env/headers) stays behind `full: true`.
  const mcpImportedListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, ListedImport<ImportedMcpEntry>>({
    id: "mcp_imported_list",
    description:
      "Return the user's curated set of MCP servers — the ones they've " +
      "imported from discovered local tool and workspace configs into the daemon. " +
      "Use to know which MCPs the operator may freely call vs. ones still " +
      "showing up in `mcp_discovered_list` waiting on the user's blessing. " +
      "COMPACT BY DEFAULT: each entry carries id/alias/addedAt plus the " +
      "snapshot's source/name/type and the `server.identity` of its connection " +
      "when it can be named; pass `full: true` for the complete " +
      "entry including the full snapshot.",
    schema: mcpImportedListSchema,
    body: async () => {
      const config = await loadImportedMcps()
      return listedImports(config.imports)
    },
    project: compactImportedMcpEntry,
    keyOf: e => e.id,
    itemKey: "imports",
  })

  // ── capabilities_inventory ───────────────────────────────────────
  // Read-only, never throws — a failure in one source (MCP discovery, the
  // proxy registry, an adapter package that fails to import) becomes an
  // `error` string on that block alone; the rest of the inventory still
  // returns. See `capabilities-inventory.ts` for the shared builder (also
  // backs the `GET /capabilities/inventory` HTTP twin in http-server.ts).
  server.tool(
    "capabilities_inventory",
    "One read that answers: which MCP servers does the daemon know " +
      "(imported, discovered but not imported), are they up, what tools do " +
      "they have, which harnesses can reach them by default, who's using " +
      "them right now; and which skills are installed, for which harness. " +
      "Read-only and side-effect-free — never connects to an MCP just to " +
      "count its tools, never fetches a skill pack from the network. " +
      "Powers the `@agentproto/config` app's Capabilities section.",
    {},
    async () => {
      const inventory = await computeCapabilitiesInventory({
        registry,
        listAgentAdapters,
        mcpProxy,
      })
      return {
        content: [{ type: "text", text: JSON.stringify(inventory) }],
      }
    }
  )

  // ── capabilities_catalog ─────────────────────────────────────────
  // Read-only capability catalogue: workflows, MCP servers/bundles and the
  // daemon's own MCP status, built by the same shared builder as the HTTP
  // twin (`GET /capabilities/catalog`) and the inventory projection above.
  server.tool(
    "capabilities_catalog",
    "Read-only capability catalogue of this daemon: workflow definitions " +
      "(installed apps, registered workspaces, daemon home; recent runs, last " +
      "error, declared unwired triggers and pause derived from attached " +
      "triggers), routines (effective state) and cron jobs with routine/job/" +
      "workflow links, created, hand-authored workspace and app-bundled tools " +
      "(with paired driver kind/support/secret names), MCP imports and discovered servers as items, capability " +
      "bundles, and the daemon MCP status (endpoints, real registered-tool " +
      "count, modernEra/deferredTools config, remote tunnel status without its " +
      "token, live sessions aggregated from the in-memory observation store " +
      "since daemon boot) plus the skills block. Never writes, reconciles " +
      "routines, imports a workflow entry module, connects to a pending MCP " +
      "or starts anything; a failing source is an `error` on its block alone. " +
      "Secrets, and upstream MCP commands, args, env, URLs and headers are never " +
      "returned (the remote tunnel status carries its public URL, never its bearer token); " +
      "absolute paths only with `full: true`.",
    { full: z.boolean().optional().describe("Include absolute paths (local tools only).") },
    async (input: { full?: boolean }) => {
      const catalog = await buildCapabilitiesCatalog({
        registry,
        ...(mcpProxy ? { mcpProxy } : {}),
        ...(listAgentAdapters ? { listAgentAdapters } : {}),
        ...(ctx.opts.mcpObservations ? { mcpObservations: ctx.opts.mcpObservations } : {}),
        ...(ctx.opts.remote ? { remote: ctx.opts.remote } : {}),
        ...(ctx.opts.listRegisteredToolIds ? { listRegisteredToolIds: ctx.opts.listRegisteredToolIds } : {}),
        ...(ctx.opts.appRegistry ? { appRegistry: ctx.opts.appRegistry } : {}),
        ...(ctx.opts.workflowDefinitionSources ? { workflowDefinitionSources: ctx.opts.workflowDefinitionSources } : {}),
        ...(ctx.opts.cronScheduler ? { cronScheduler: ctx.opts.cronScheduler } : {}),
        ...(ctx.opts.routineRegistrar ? { routineRegistrar: ctx.opts.routineRegistrar } : {}),
        ...(ctx.opts.workflowRunner ? { workflowRunner: ctx.opts.workflowRunner } : {}),
        ...(ctx.opts.daemonVersion ? { version: ctx.opts.daemonVersion } : {}),
        ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
        ...(input.full !== undefined ? { full: input.full } : {}),
      })
      return {
        content: [{ type: "text", text: JSON.stringify(catalog) }],
      }
    }
  )

}
