/**
 * `approvals.routing`: where the daemon sends an approval for the owner.
 *
 * This is the delivery half of a target's setting. The execution half lives
 * in `tools.modes` (`tool-mode/index.ts`): which mode a call runs under
 * (`auto`, `approve`, `bypass`) and who may answer it. The two are resolved
 * separately, over the same target keys, because a routing change must never
 * rewrite a mode pin and vice versa. The `tools.modes` line was made an object
 * on purpose so this per-principal section could sit next to it without a
 * format break (`tool-mode/index.ts`).
 *
 * Shape (`approvals.routing` in `~/.agentproto/config.json`):
 *
 *   {
 *     "owner": {
 *       "app:crm/send_mail": { "channels": ["owner-telegram"], "urgency": "high", "ttlMs": 900000, "onUndelivered": "deny" },
 *       "action:mail:send":  { "channels": ["owner-telegram"] },
 *       "app:crm/*":         { "urgency": "low" },
 *       "default":           { "channels": ["owner-telegram"] }
 *     }
 *   }
 *
 * One block per principal; only `owner` is read today. A line is keyed by a
 * target id (the grammar of `permissions/target-id.ts`, so a trailing `*` is
 * a prefix), the reserved key `default` for the owner's global fallback, or an
 * `action:<id>` for a declared action. Fields:
 *
 *   channels      ids of entries in `reach.routes.owner[]` (never a kind).
 *   urgency       `low` | `normal` | `high` (the same scale as a mode line).
 *   ttlMs         how long the decision stays deliverable, in ms.
 *   onUndelivered `wait` (default) keeps the approval open, `deny` fails it.
 *
 * Resolution is pure and per call. Mode and channel walk the same priority
 * ladder independently; the channel side is the one implemented here:
 *
 *   1. the tool's exact line (`app:crm/send_mail`)
 *   2. the declared action's line (`action:mail:send`)
 *   3. the longest matching prefix (`app:crm/*`)
 *   4. the app's own default line
 *   5. the owner's global default (`default`)
 *   6. nothing: the session chat surface only
 *
 * "Session chat only" is the fail-closed default: no external channel, but
 * the decision is still on the app's own surface, never "no control".
 *
 * The key is read from the config file and is not a `config_set`-writable
 * key: an unknown key is refused, so the owner edits `config.json`. Loading
 * validates the shape, refuses `channels` on a line whose target is pinned
 * `auto` or `bypass` (such a call asks no decision), warns for a channel that
 * is not in the route and falls that line back to the session chat surface,
 * and converts the legacy `approvals.permissionTelegramTools` /
 * `approvals.telegramApprovalCards` settings into equivalent lines.
 */

import { z } from "zod"

import { getConfigKey, type AgentprotoConfig } from "../config/config.js"
import { actionTarget, nativeTarget, targetMatches } from "../permissions/target-id.js"

/** The config path the routing table lives under. */
export const APPROVAL_ROUTING_CONFIG_KEY = "approvals.routing"

/** The reserved key inside a principal block: the owner's global default. */
export const APPROVAL_ROUTING_DEFAULT_KEY = "default"

/** How pressing the approval is (same scale as a `tools.modes` line). */
export type ApprovalRoutingUrgency = "low" | "normal" | "high"

/** What an undelivered decision does: `wait` keeps it open, `deny` fails it. */
export type ApprovalUndelivered = "wait" | "deny"

/** One routing line. Every field is optional; absent fields inherit nothing. */
export interface ApprovalRoutingLine {
  /** Ids of `reach.routes.<principal>[]` entries that may carry the decision. */
  channels?: string[]
  urgency?: ApprovalRoutingUrgency
  ttlMs?: number
  onUndelivered?: ApprovalUndelivered
}

/** One principal's block: target key -> line. */
export type ApprovalRoutingBlock = Record<string, ApprovalRoutingLine>

/** The whole `approvals.routing` table: one block per principal. */
export type ApprovalRoutingConfig = Record<string, ApprovalRoutingBlock>

/** The line shape, validated. Unknown fields pass through for forward compatibility. */
export const approvalRoutingLineSchema = z
  .object({
    channels: z.array(z.string().min(1)).optional(),
    urgency: z.enum(["low", "normal", "high"]).optional(),
    ttlMs: z.number().int().positive().optional(),
    onUndelivered: z.enum(["wait", "deny"]).optional(),
  })
  .passthrough()

/** The table shape: principal -> target key -> line. */
export const approvalRoutingConfigSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), approvalRoutingLineSchema),
)

/** A malformed or refused routing table. Loading fails closed on it. */
export class ApprovalRoutingError extends Error {
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`invalid approvals.routing: ${issues.join("; ")}`)
    this.name = "ApprovalRoutingError"
    this.issues = issues
  }
}

/** Where one resolved channel line came from. */
export type ApprovalRoutingSource = "user-tool" | "user-action" | "user-prefix" | "app-default" | "user-default" | "none"

/** The channel a call resolves to, plus its delivery hints. */
export interface ResolvedApprovalRouting {
  /** Route entry ids; empty means the session chat surface only. */
  channels: string[]
  urgency?: ApprovalRoutingUrgency
  ttlMs?: number
  onUndelivered: ApprovalUndelivered
  source: ApprovalRoutingSource
}

/** The fail-closed default: session chat only, wait on an undelivered one. */
function noRouting(): ResolvedApprovalRouting {
  return { channels: [], onUndelivered: "wait", source: "none" }
}

/** What a channel resolution needs to know about the call. */
export interface ApprovalRoutingLookup {
  /** The call's canonical target id. */
  target: string
  /** The action the tool declares, when it does. */
  action?: string
  /** The app's own default line, when it declares one. */
  appDefault?: ApprovalRoutingLine
  /** The principal; only `owner` is read today. Defaults to `owner`. */
  principal?: string
}

function toResolved(line: ApprovalRoutingLine, source: ApprovalRoutingSource): ResolvedApprovalRouting {
  return {
    channels: [...(line.channels ?? [])],
    ...(line.urgency !== undefined ? { urgency: line.urgency } : {}),
    ...(line.ttlMs !== undefined ? { ttlMs: line.ttlMs } : {}),
    onUndelivered: line.onUndelivered ?? "wait",
    source,
  }
}

/** The longest trailing-`*` key in the block that matches `target`. */
function longestPrefixKey(block: ApprovalRoutingBlock, target: string): string | undefined {
  let best: string | undefined
  for (const key of Object.keys(block)) {
    if (!key.endsWith("*")) continue
    if (!targetMatches(key, target)) continue
    if (best === undefined || key.length > best.length) best = key
  }
  return best
}

/**
 * Resolve the channel for one call, over the priority ladder. Pure: reads only
 * the given table and lookup, so a settings change applies on the next call
 * with nothing to reload.
 */
export function resolveApprovalRouting(
  routing: ApprovalRoutingConfig | undefined,
  lookup: ApprovalRoutingLookup,
): ResolvedApprovalRouting {
  const block = routing?.[lookup.principal ?? "owner"]
  if (block === undefined) return noRouting()
  const exact = block[lookup.target]
  if (exact !== undefined) return toResolved(exact, "user-tool")
  if (lookup.action !== undefined) {
    const byAction = block[actionTarget(lookup.action)]
    if (byAction !== undefined) return toResolved(byAction, "user-action")
  }
  const prefix = longestPrefixKey(block, lookup.target)
  if (prefix !== undefined) return toResolved(block[prefix]!, "user-prefix")
  if (lookup.appDefault !== undefined) return toResolved(lookup.appDefault, "app-default")
  const global = block[APPROVAL_ROUTING_DEFAULT_KEY]
  if (global !== undefined) return toResolved(global, "user-default")
  return noRouting()
}

/** One `reach.routes.<principal>[]` entry, only the bits routing needs. */
export interface ApprovalRouteEntryRef {
  id: string
  kind?: string
}

/** What loading the table needs: the route a channel id must name. */
export interface LoadApprovalRoutingOptions {
  /** The owner's configured route. When omitted, channel ids are not checked. */
  route?: readonly ApprovalRouteEntryRef[]
}

export interface LoadedApprovalRouting {
  routing: ApprovalRoutingConfig
  warnings: string[]
}

/**
 * Read, validate and normalize `approvals.routing` from a loaded config.
 *
 * Throws {@link ApprovalRoutingError} on a malformed table, or when a line
 * lists `channels` for a target pinned `auto` or `bypass` in `tools.modes`.
 * Non-fatal problems (a converted legacy key, a channel missing from the
 * route) are returned as warnings; a line whose channels all miss the route
 * keeps an empty channel list, the session chat surface only.
 */
export function loadApprovalRouting(
  config: AgentprotoConfig,
  opts: LoadApprovalRoutingOptions = {},
): LoadedApprovalRouting {
  const raw = getConfigKey(config, APPROVAL_ROUTING_CONFIG_KEY)
  const parsed = approvalRoutingConfigSchema.safeParse(raw ?? {})
  if (!parsed.success) {
    throw new ApprovalRoutingError(
      parsed.error.issues.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`),
    )
  }
  const routing = structuredClone(parsed.data) as unknown as ApprovalRoutingConfig
  const warnings: string[] = []
  const route = opts.route
  const telegramId = route?.find(entry => entry.kind === "telegram")?.id
  convertLegacy(config, routing, telegramId, warnings)
  refuseChannelsOnAutoOrBypass(config, routing)
  if (route !== undefined) dropAbsentChannels(routing, new Set(route.map(entry => entry.id)), warnings)
  return { routing, warnings }
}

/** The legacy telegram settings, turned into equivalent routing lines. */
function convertLegacy(
  config: AgentprotoConfig,
  routing: ApprovalRoutingConfig,
  telegramId: string | undefined,
  warnings: string[],
): void {
  const tools = getConfigKey(config, "approvals.permissionTelegramTools")
  const cards = getConfigKey(config, "approvals.telegramApprovalCards")
  const channel = telegramId ?? "telegram"
  const owner = (routing.owner ??= {})
  const converted: string[] = []
  if (cards === true && owner[APPROVAL_ROUTING_DEFAULT_KEY] === undefined) {
    owner[APPROVAL_ROUTING_DEFAULT_KEY] = { channels: [channel] }
    converted.push(`approvals.telegramApprovalCards -> ${APPROVAL_ROUTING_DEFAULT_KEY}`)
  }
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (typeof tool !== "string" || tool.trim() === "") continue
      const key = nativeTarget(tool)
      if (owner[key] !== undefined) continue
      owner[key] = { channels: [channel] }
      converted.push(`approvals.permissionTelegramTools (${tool}) -> ${key}`)
    }
  }
  if (converted.length > 0) {
    warnings.push(
      `approvals.routing: converted legacy settings into routing lines on the telegram channel: ${converted.join(", ")}. Prefer approvals.routing.`,
    )
  }
}

/** Refuse `channels` on a target whose mode line is `auto` or `bypass`. */
function refuseChannelsOnAutoOrBypass(config: AgentprotoConfig, routing: ApprovalRoutingConfig): void {
  const modes = getConfigKey(config, "tools.modes")
  if (modes === null || typeof modes !== "object" || Array.isArray(modes)) return
  const issues: string[] = []
  for (const [principal, block] of Object.entries(routing)) {
    for (const [key, line] of Object.entries(block)) {
      if (line.channels === undefined || line.channels.length === 0) continue
      const mode = modeOf((modes as Record<string, unknown>)[key])
      if (mode === "auto" || mode === "bypass") {
        issues.push(
          `${principal}.${key}: channels are refused on a ${mode} line (an ${mode} call asks no decision); move the channels to an approve line`,
        )
      }
    }
  }
  if (issues.length > 0) throw new ApprovalRoutingError(issues)
}

/** The mode a stored line names, normalizing the deprecated `human` alias. */
function modeOf(raw: unknown): string | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const mode = (raw as { mode?: unknown }).mode
  if (mode === "human") return "approve"
  return typeof mode === "string" ? mode : undefined
}

/** Warn for, and drop, any channel id the route does not hold. */
function dropAbsentChannels(
  routing: ApprovalRoutingConfig,
  routeIds: ReadonlySet<string>,
  warnings: string[],
): void {
  for (const [principal, block] of Object.entries(routing)) {
    for (const [key, line] of Object.entries(block)) {
      if (line.channels === undefined || line.channels.length === 0) continue
      const kept = line.channels.filter(channel => routeIds.has(channel))
      const missing = line.channels.filter(channel => !routeIds.has(channel))
      if (missing.length === 0) continue
      line.channels = kept
      const names = missing.map(channel => `"${channel}"`).join(", ")
      warnings.push(
        `approvals.routing: ${principal}.${key} lists ${names} not present in reach.routes.${principal}; ` +
          (kept.length > 0 ? `keeping ${kept.join(", ")}` : "falling back to the session chat surface only"),
      )
    }
  }
}
