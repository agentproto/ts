/**
 * `approvals.routing`: where the daemon sends an approval for the owner.
 *
 * This is the delivery half of a target's setting and lives with REACH. The
 * execution half lives in `tools.modes` (`tool-mode/index.ts`): which mode a
 * call runs under (`auto`, `approve`, `bypass`) and who may answer it. The two
 * are resolved separately, over the same target keys, because a routing change
 * must never rewrite a mode pin and vice versa. The `tools.modes` line was
 * made an object on purpose so this per-principal section could sit next to it
 * without a format break (`tool-mode/index.ts`).
 *
 * Shape (`approvals.routing` in `~/.agentproto/config.json`):
 *
 *   {
 *     "owner": {
 *       "app:crm/send_mail": { "channels": ["owner-tg"], "urgency": "high", "ttlMs": 900000, "onUndelivered": "deny" },
 *       "action:mail:send":  { "channels": ["owner-tg"] },
 *       "app:crm/*":         { "urgency": "low" },
 *       "default":           { "channels": ["owner-tg"] }
 *     }
 *   }
 *
 * One block per principal; the daemon reads `owner` today, and the resolver
 * takes a principal so a later caller can name another. A line is keyed by a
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
 * ladder independently; the channel side is the one implemented here. Every
 * field of a line is resolved on its own: a line fixes only what it writes,
 * and each of `channels`, `urgency`, `ttlMs` and `onUndelivered` takes the
 * value of the FIRST line on the ladder that fixes THAT field
 * (`onUndelivered` defaults to `wait`, the others stay absent):
 *
 *   1. the tool's exact line (`app:crm/send_mail`)
 *   2. the declared action's line (`action:mail:send`)
 *   3. the longest matching prefix (`app:crm/*`)
 *   4. the app's own default line
 *   5. the owner's global default (`default`)
 *
 * A line without a `channels` field fixes no channel (a line may pin only
 * the mode, or only the channel); an explicit `channels: []` fixes the
 * session chat surface only. When no line on the ladder fixes any,
 * `channelsFixed` is absent: the caller falls back to the whole route, the
 * pre-routing behaviour. The `source` stays the level of the line that
 * answers (the first line present at all); `approval_routing_explain`
 * reports, per field, the level that fixed it.
 *
 * The fail-closed floor is unchanged: a resolution that fixes no channel
 * keeps the decision on the app's own surface (session chat), never "no
 * control".
 *
 * The key is read from the config file and is not a `config_set`-writable
 * key: an unknown key is refused, so the owner edits `config.json`. It is not
 * typed on `ApprovalsConfig` because `config.ts` is a frozen file and
 * importing this module there would close a `config` <-> `reach` cycle; the
 * schema below is its source of truth. Loading
 * validates the shape, refuses `channels` on a line whose target is pinned
 * `bypass` (an `auto` call can still ask through the action gate, so a route
 * there is meaningful), warns for a channel that
 * is not in the route and falls that line back to the session chat surface,
 * and converts the legacy `approvals.telegramApprovalCards` setting into
 * equivalent lines. The
 * legacy conversion uses the ids of the route's Telegram entries; with no
 * such entry the converted line keeps an empty channel list, the session chat
 * surface only, with a warning.
 *
 * The resolver is read-only: delivery still follows the prior path until a
 * later step reads it.
 */

import { z } from "zod"

import { getConfigKey, type AgentprotoConfig } from "../config/config.js"
import { actionTarget, isTargetId, targetMatches } from "../permissions/target-id.js"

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

/** One ladder level a field was fixed at: the level and, when it holds one,
 *  the key that fixed it. */
export interface ApprovalRoutingFieldFix {
  source: ApprovalRoutingSource
  /** The target itself on an exact line, the `action:<id>` on an action
   *  line, the matching prefix, or `default`. Absent on an app default. */
  matchedKey?: string
}

/** The channel a call resolves to, plus its delivery hints. */
export interface ResolvedApprovalRouting {
  /** The fixed channel ids, when a line fixes them; empty means the session
   *  chat surface only. When no line fixes any, empty and
   *  `channelsFixed` absent: the caller falls back to the whole route. */
  channels: string[]
  /** Present (true) only when a line on the ladder carries `channels`, an
   *  explicit empty list included. Absent: no line fixes the channels. */
  channelsFixed?: true
  urgency?: ApprovalRoutingUrgency
  ttlMs?: number
  onUndelivered: ApprovalUndelivered
  /** The level of the line that answers: the first one present at all,
   *  whatever it fixes. */
  source: ApprovalRoutingSource
}

/** The fail-closed default: nothing answers, no channel is fixed (the caller
 *  falls back to the whole route; the decision stays on the app's own
 *  surface). */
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

/** One hit of the ladder walk: the line found, its level and its key. */
interface LadderHit {
  line: ApprovalRoutingLine
  source: ApprovalRoutingSource
  key?: string
}

/** The first level on the ladder whose line satisfies `pick`. */
function findFixing(
  block: ApprovalRoutingBlock,
  lookup: ApprovalRoutingLookup,
  pick: (line: ApprovalRoutingLine) => boolean,
): LadderHit | undefined {
  const exact = block[lookup.target]
  if (exact !== undefined && pick(exact)) return { line: exact, source: "user-tool", key: lookup.target }
  if (lookup.action !== undefined) {
    const key = actionTarget(lookup.action)
    const line = block[key]
    if (line !== undefined && pick(line)) return { line, source: "user-action", key }
  }
  const prefix = longestPrefixKey(block, lookup.target)
  const prefixLine = prefix !== undefined ? block[prefix] : undefined
  if (prefixLine !== undefined && pick(prefixLine)) return { line: prefixLine, source: "user-prefix", key: prefix }
  if (lookup.appDefault !== undefined && pick(lookup.appDefault)) {
    return { line: lookup.appDefault, source: "app-default" }
  }
  const global = block[APPROVAL_ROUTING_DEFAULT_KEY]
  if (global !== undefined && pick(global)) return { line: global, source: "user-default", key: APPROVAL_ROUTING_DEFAULT_KEY }
  return undefined
}

/**
 * Resolve the channel and the hints for one call, over the priority ladder.
 * Pure: reads only the given table and lookup, so a settings change applies
 * on the next call with nothing to reload.
 *
 * Every field is resolved on its own: the first line on the ladder that
 * fixes that field wins (see the module doc). `source` stays the level of
 * the line that answers, the first one present at all.
 */
export function resolveApprovalRouting(
  routing: ApprovalRoutingConfig | undefined,
  lookup: ApprovalRoutingLookup,
): ResolvedApprovalRouting {
  const block = routing?.[lookup.principal ?? "owner"]
  if (block === undefined) return noRouting()
  const answered = findFixing(block, lookup, () => true)
  if (!answered) return noRouting()
  const channels = findFixing(block, lookup, line => line.channels !== undefined)
  const urgency = findFixing(block, lookup, line => line.urgency !== undefined)
  const ttl = findFixing(block, lookup, line => line.ttlMs !== undefined)
  const undelivered = findFixing(block, lookup, line => line.onUndelivered !== undefined)
  return {
    channels: [...(channels?.line.channels ?? [])],
    ...(channels !== undefined ? { channelsFixed: true as const } : {}),
    ...(urgency !== undefined ? { urgency: urgency.line.urgency } : {}),
    ...(ttl !== undefined ? { ttlMs: ttl.line.ttlMs } : {}),
    onUndelivered: undelivered?.line.onUndelivered ?? "wait",
    source: answered.source,
  }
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
 * lists `channels` for a target pinned `bypass` in `tools.modes`.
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
  const routing: ApprovalRoutingConfig = {}
  const badKeys: string[] = []
  for (const [principal, block] of Object.entries(parsed.data)) {
    const cloned: ApprovalRoutingBlock = {}
    for (const [key, line] of Object.entries(block)) {
      if (!isApprovalRoutingKey(key)) badKeys.push(`${principal}.${key}`)
      cloned[key] = {
        ...(line.channels !== undefined ? { channels: [...line.channels] } : {}),
        ...(line.urgency !== undefined ? { urgency: line.urgency } : {}),
        ...(line.ttlMs !== undefined ? { ttlMs: line.ttlMs } : {}),
        ...(line.onUndelivered !== undefined ? { onUndelivered: line.onUndelivered } : {}),
      }
    }
    routing[principal] = cloned
  }
  if (badKeys.length > 0) {
    throw new ApprovalRoutingError(
      badKeys.map(key => `${key}: not a target id, an action:<id>, a trailing-* prefix or "default"`),
    )
  }
  const warnings: string[] = []
  const route = opts.route
  const derived = convertLegacy(config, routing, route, warnings)
  refuseChannelsOnBypass(config, routing, derived, warnings)
  if (route !== undefined) dropAbsentChannels(routing, new Set(route.map(entry => entry.id)), warnings)
  return { routing, warnings }
}

/** True for a routing key: a target id (prefix included), an `action:<id>`,
 *  or the global `default`. */
export function isApprovalRoutingKey(key: string): boolean {
  return key === APPROVAL_ROUTING_DEFAULT_KEY || isTargetId(key)
}

/** The principal's `reach.routes.<principal>` entries, only the bits
 *  routing checks (id, kind). `undefined` when the principal declares no
 *  route, so the caller can skip the channel check the same way
 *  {@link loadApprovalRouting} does. */
export function reachRoutesForPrincipal(
  config: AgentprotoConfig,
  principal: string,
): ApprovalRouteEntryRef[] | undefined {
  const routes = getConfigKey(config, "reach.routes")
  if (routes === null || typeof routes !== "object" || Array.isArray(routes)) return undefined
  const entries = (routes as Record<string, unknown>)[principal]
  if (!Array.isArray(entries)) return undefined
  return entries
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map(entry => ({
      id: typeof entry.id === "string" ? entry.id : "",
      ...(typeof entry.kind === "string" ? { kind: entry.kind } : {}),
    }))
    .filter(entry => entry.id !== "")
}

/** The legacy telegram settings, turned into equivalent routing lines. Returns the `principal.key` it added. */
function convertLegacy(
  config: AgentprotoConfig,
  routing: ApprovalRoutingConfig,
  route: readonly ApprovalRouteEntryRef[] | undefined,
  warnings: string[],
): Set<string> {
  const cards = getConfigKey(config, "approvals.telegramApprovalCards")
  const owner: ApprovalRoutingBlock = routing.owner ?? {}
  routing.owner = owner
  const converted: string[] = []
  const derived = new Set<string>()
  // A legacy telegram setting targets route entries by id, never by kind.
  const routeIds = route?.map(entry => entry.id) ?? []
  const telegramIds = route?.filter(entry => entry.kind === "telegram").map(entry => entry.id) ?? []
  const hasOtherChannels = route?.some(entry => entry.kind !== "telegram") ?? false
  // The legacy setting only knew about the daemon's Telegram card. On a route
  // that also carries another channel, pinning the converted line to the
  // Telegram entries alone would silently narrow the route: keep every route
  // channel, in route order, and say so in the load warnings.
  const channels = hasOtherChannels && telegramIds.length > 0 ? routeIds : telegramIds
  const addLine = (key: string, label: string): void => {
    if (owner[key] !== undefined) return
    owner[key] = { channels: [...channels] }
    derived.add(`owner.${key}`)
    converted.push(`${label} -> ${key}`)
  }
  if (cards === true) addLine(APPROVAL_ROUTING_DEFAULT_KEY, "approvals.telegramApprovalCards")
  if (converted.length === 0) return derived
  if (telegramIds.length === 0) {
    warnings.push(
      `approvals.routing: converted legacy settings (${converted.join(", ")}) but reach.routes.owner has no telegram entry; those lines fall back to the session chat surface only. Prefer approvals.routing.`,
    )
    return derived
  }
  if (hasOtherChannels) {
    warnings.push(
      `approvals.routing: converted legacy settings into routing lines on the whole route (${routeIds.map(id => `"${id}"`).join(", ")}), keeping every channel in route order because reach.routes.owner also has non-telegram entries: ${converted.join(", ")}. Prefer approvals.routing.`,
    )
    return derived
  }
  warnings.push(
    `approvals.routing: converted legacy settings into routing lines on ${telegramIds.map(id => `"${id}"`).join(", ")}: ${converted.join(", ")}. Prefer approvals.routing.`,
  )
  return derived
}

/**
 * Refuse `channels` on a target whose mode line is `bypass`.
 *
 * An `auto` line may still ask through the action gate, so its channels are
 * allowed. A `bypass` line asks no decision, so its channels are refused: the
 * config must move them to an `approve` line. A line derived from a legacy
 * setting only warns and drops its channels, so a config that loaded before
 * this table existed still loads.
 */
function refuseChannelsOnBypass(
  config: AgentprotoConfig,
  routing: ApprovalRoutingConfig,
  legacyDerived: ReadonlySet<string>,
  warnings: string[],
): void {
  const modes = getConfigKey(config, "tools.modes")
  if (modes === null || typeof modes !== "object" || Array.isArray(modes)) return
  const issues: string[] = []
  for (const [principal, block] of Object.entries(routing)) {
    for (const [key, line] of Object.entries(block)) {
      if (line.channels === undefined || line.channels.length === 0) continue
      const mode = modeOf((modes as Record<string, unknown>)[key])
      if (mode !== "bypass") continue
      if (legacyDerived.has(`${principal}.${key}`)) {
        line.channels = []
        warnings.push(
          `approvals.routing: the legacy line ${principal}.${key} targets a call pinned ${mode}; its channel is dropped, falling back to the session chat surface only.`,
        )
        continue
      }
      issues.push(
        `${principal}.${key}: channels are refused on a bypass line; such a call asks no decision, so move the channels to an approve line`,
      )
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

/** What one explain call answers about a target. */
export interface ApprovalRoutingExplain {
  /** The principal whose block was read (the owner unless named). */
  principal: string
  /** The target that was resolved. */
  target: string
  /** The action named alongside the target, when given. */
  action?: string
  /** The key that answered, when a line matched (the target itself on an
   *  exact line, `action:<id>` on an action line, the matching prefix, or
   *  `default`). Undefined when nothing matched (source `app-default` or
   *  `none`). */
  matchedKey?: string
  /** The priority level that answered, per the ladder's order. */
  source: ApprovalRoutingSource
  /** The routing the target resolves to. */
  resolved: ResolvedApprovalRouting
  /** Which ladder level fixed each resolved field, per the same walk the
   *  resolver applies. A field the resolution left at its default is
   *  absent (an unfixed `onUndelivered` reads `wait`, an unfixed `urgency`
   *  or `ttlMs` reads absent). */
  fields: {
    channels?: ApprovalRoutingFieldFix
    urgency?: ApprovalRoutingFieldFix
    ttlMs?: ApprovalRoutingFieldFix
    onUndelivered?: ApprovalRoutingFieldFix
  }
  /** The load-time warnings the table produced (the same ones a daemon
   *  boot reports). */
  warnings: readonly string[]
}

/** What one explain call reads. */
export interface ApprovalRoutingExplainOptions {
  /** The call's canonical target id to resolve. */
  target: string
  /** The action the tool declares, when it does. */
  action?: string
  /** The principal; `owner` by default. */
  principal?: string
  /** The route entries to check channels against. Absent: channels are
   *  not checked against any route. */
  route?: readonly ApprovalRouteEntryRef[]
}

/**
 * Explain how one target resolves: the line that answered, the priority
 * level that gave it, the resolved channels and hints, and the table's
 * load-time warnings. Read-only: pure over the given config, never written
 * anywhere. Backed by the same {@link loadApprovalRouting} +
 * {@link resolveApprovalRouting} the daemon applies.
 */
export function explainApprovalRouting(
  config: AgentprotoConfig,
  opts: ApprovalRoutingExplainOptions,
): ApprovalRoutingExplain {
  const principal = opts.principal ?? "owner"
  const { routing, warnings } = loadApprovalRouting(config, { ...(opts.route ? { route: opts.route } : {}) })
  const resolved = resolveApprovalRouting(routing, {
    target: opts.target,
    ...(opts.action !== undefined ? { action: opts.action } : {}),
    principal,
  })
  const matchedKey = matchedKeyOf(routing[principal] ?? {}, opts, resolved)
  const block = routing[principal] ?? {}
  const lookup: ApprovalRoutingLookup = {
    target: opts.target,
    ...(opts.action !== undefined ? { action: opts.action } : {}),
    principal,
  }
  const fix = (pick: (line: ApprovalRoutingLine) => boolean): ApprovalRoutingFieldFix | undefined => {
    const hit = findFixing(block, lookup, pick)
    return hit && { source: hit.source, ...(hit.key !== undefined ? { matchedKey: hit.key } : {}) }
  }
  const fields: ApprovalRoutingExplain["fields"] = {}
  if (resolved.channelsFixed === true) {
    const f = fix(line => line.channels !== undefined)
    if (f) fields.channels = f
  }
  if (resolved.urgency !== undefined) {
    const f = fix(line => line.urgency !== undefined)
    if (f) fields.urgency = f
  }
  if (resolved.ttlMs !== undefined) {
    const f = fix(line => line.ttlMs !== undefined)
    if (f) fields.ttlMs = f
  }
  const undeliveredFix = fix(line => line.onUndelivered !== undefined)
  if (undeliveredFix) fields.onUndelivered = undeliveredFix
  return {
    principal,
    target: opts.target,
    ...(opts.action !== undefined ? { action: opts.action } : {}),
    ...(matchedKey !== undefined ? { matchedKey } : {}),
    source: resolved.source,
    resolved,
    fields,
    warnings,
  }
}

/** The key that answered the resolution, from the level the resolver named. */
function matchedKeyOf(
  block: ApprovalRoutingBlock,
  opts: ApprovalRoutingExplainOptions,
  resolved: ResolvedApprovalRouting,
): string | undefined {
  switch (resolved.source) {
    case "user-tool":
      return opts.target
    case "user-action":
      return opts.action !== undefined ? actionTarget(opts.action) : undefined
    case "user-prefix":
      return longestPrefixKey(block, opts.target)
    case "user-default":
      return APPROVAL_ROUTING_DEFAULT_KEY
    case "app-default":
    case "none":
      return undefined
  }
}
