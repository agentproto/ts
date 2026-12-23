/**
 * User-settable execution mode for an app-bundled tool call.
 *
 * A target carries one of three modes:
 *
 *   `auto`    the call runs without a prompt; the action gate's `ask` verdict
 *             still routes through the approval engine.
 *   `approve` the approval engine is always consulted (the `always`
 *             behaviour). The deprecated `human` spelling reads as this mode
 *             with approver `human`.
 *   `bypass`  the call runs without a prompt and the action gate's `ask`
 *             verdict is ignored; an explicit `deny` verdict is still applied.
 *
 * The mode is resolved per call (never cached): a settings change takes
 * effect on the next call without reloading anything. Resolution reads the
 * daemon configuration's `tools.modes` record, keyed by target id:
 *
 *   `app:<appId>/<toolId>`  one app-bundled tool
 *   `action:<action>`       every tool declared as performing that action
 *   `policy:<name>`         every tool whose approval class references that
 *                           policy (`approval: "policy:<name>"`)
 *
 * The target grammar is shared with the rest of the daemon
 * (`permissions/target-id.ts`), so `harness:` and `workflow:` ids are known
 * to it; this surface still accepts only `app:` and `action:` ids, because no
 * call site produces the rest yet.
 *
 * `bypass` binds to the daemon's owner only (one owner today): a session or
 * an orchestrator never receives it, delegated or otherwise. The line shape
 * is an object on purpose, so a later per-principal section can extend it
 * without a format break; nothing of that section is exposed yet.
 */

import { loadConfig } from "../config/config.js"
import type { ApprovalApprover } from "../approvals/types.js"
import { actionTarget, appTarget, parseTargetId, policyTarget } from "../permissions/target-id.js"

/** The modes a target can be pinned to. */
export type ToolExecutionMode = "auto" | "approve" | "bypass"

/** Who may answer an `approve` call. Default `human`; read by a later step. */
export type ToolApprover = ApprovalApprover

/**
 * One settings line. `approver` only rides on `approve` (refused on `auto`
 * and `bypass` at validation); it is written onto the approval request and
 * read by a later step, so it changes no behaviour in this PR. The other
 * fields are delivery hints, validated and unread. The line is an object on
 * purpose: a later per-principal section extends it without a format break,
 * and nothing of that section is exposed yet.
 */
export interface ToolModeSetting {
  mode: ToolExecutionMode
  /** Only with `approve`; default `human`. Written onto the request, read later. */
  approver?: ToolApprover
  /** Validated, unread for now: which channels may carry the decision. */
  channels?: string[]
  /** Validated, unread for now: how pressing the call is. */
  urgency?: "low" | "normal" | "high"
  /** Validated, unread for now: how long the decision stays deliverable. */
  ttlMs?: number
  /** Validated, unread for now: what to do with an undelivered decision. */
  onUndelivered?: "drop" | "hold"
}

/** How the applied mode was chosen: a per-tool pin, an action pin, a policy pin, or the tool's own declaration. */
export type ToolModeSource = "user-tool" | "user-action" | "user-policy" | "app-default"

export interface ResolvedToolMode {
  mode: ToolExecutionMode
  source: ToolModeSource
  /** The resolved approver when the mode is `approve`; default `human`. */
  approver?: ToolApprover
}

/** The metadata key a TOOL.md uses to declare the action it performs. */
export const TOOL_ACTION_METADATA_KEY = "agentproto.action"

/** The config record the per-target modes are read from (`tools.modes`). */
export const TOOL_MODES_CONFIG_KEY = "tools.modes"

/** Every mode, in the order the write surfaces accept them. `human` is the deprecated read alias of `approve`. */
export const TOOL_EXECUTION_MODES = ["auto", "approve", "bypass"] as const

/** Every approver, in the order the write surfaces accept them. */
export const TOOL_APPROVERS = ["human", "agent", "any"] as const

/** What one mode resolution needs to know about the call. */
export interface ToolModeResolverInput {
  appId: string
  toolId: string
  /** The action the TOOL.md declares, when it does. */
  action?: string
  /** The policy name the tool's `approval: "policy:<name>"` class references, when it does. */
  policy?: string
  /** The caller's principal: `"owner"` (the daemon's owner, the only one today) or a session id. */
  principal?: string
  /** The tool's own default, from its declared `approval` class. */
  appDefault?: ToolExecutionMode
}

/** Resolves one call's mode. The daemon installs one that reads the config. */
export type ToolModeResolver = (input: ToolModeResolverInput) => Promise<ResolvedToolMode | undefined> | ResolvedToolMode | undefined

/** The action an app tool performs, from its TOOL.md metadata. */
export function declaredToolAction(metadata: Record<string, unknown> | undefined): string | undefined {
  const action = metadata?.[TOOL_ACTION_METADATA_KEY]
  return typeof action === "string" && action.trim() !== "" ? action : undefined
}

/**
 * The settings line as a stored read may hold it: the mode may still carry
 * the deprecated `human` spelling. `isToolModeSetting` accepts it and the
 * resolution normalizes it to `approve` before anything narrows the mode;
 * every written or returned line keeps the canonical {@link ToolModeSetting}.
 */
export type StoredToolModeSetting = Omit<ToolModeSetting, "mode"> & { mode: ToolExecutionMode | "human" }

/**
 * The mode that applies to one call, or `undefined` when nothing pins it.
 * A user setting on the tool wins over one on the action, which wins over
 * one on the policy, which wins over the tool's own declaration (`appDefault`).
 */
export function resolveMode(
  settings: Readonly<Record<string, StoredToolModeSetting>> | undefined,
  target: string,
  principal?: string,
): ResolvedToolMode | undefined {
  const line = settings?.[target]
  if (line === undefined) return undefined
  // `bypass` binds to the daemon's owner only: a session principal or an
  // orchestrator never receives it, delegated or otherwise.
  if (line.mode === "bypass" && principal !== "owner") return undefined
  // The deprecated alias resolves as its canonical mode, with approver `human`.
  const mode = line.mode === "human" ? "approve" : line.mode
  return {
    mode,
    source: target.startsWith("policy:") ? "user-policy" : target.startsWith("action:") ? "user-action" : "user-tool",
    ...(mode === "approve" ? { approver: line.approver ?? "human" } : {}),
  }
}

/** The qualified target id one call is keyed by. */
export function appToolModeTarget(appId: string, toolId: string): string {
  return appTarget(appId, toolId)
}
export function toolModeForApprovalClass(approval: string | undefined): ToolExecutionMode | undefined {
  switch (approval) {
    case "auto":
      return "auto"
    case "always":
      return "approve"
    default:
      // `on-mutate` and `policy:<ref>` carry no single mode here: they are
      // resolved by the caller (mutates check, policy resolver).
      return undefined
  }
}

/**
 * The mode that applies to one call, or `undefined` when nothing pins it.
 * A user setting on the tool wins over one on the action, which wins over
 * one on the policy, which wins over the tool's own declaration (`appDefault`).
 */
export function resolveToolExecutionMode(
  modes: Readonly<Record<string, StoredToolModeSetting>> | undefined,
  input: ToolModeResolverInput,
): ResolvedToolMode | undefined {
  const tool = resolveMode(modes, appToolModeTarget(input.appId, input.toolId), input.principal)
  if (tool !== undefined) return tool
  if (input.action !== undefined) {
    // The action pin is stored under its prefixed target id (`action:<name>`).
    const byAction = resolveMode(modes, actionTarget(input.action), input.principal)
    if (byAction !== undefined) return byAction
  }
  if (input.policy !== undefined) {
    // The policy pin is stored under `policy:<name>`: it applies to every tool
    // whose approval class references that policy, after the more specific
    // tool and action pins.
    const byPolicy = resolveMode(modes, policyTarget(input.policy), input.principal)
    if (byPolicy !== undefined) return byPolicy
  }
  if (input.appDefault !== undefined) return { mode: input.appDefault, source: "app-default" }
  return undefined
}

/** The per-target modes held by one daemon configuration object. A stored `human` mode reads as its `approve` alias with approver `human`. */
export function toolModesFromConfig(config: unknown): Record<string, ToolModeSetting> | undefined {
  const modes = (config as { tools?: { modes?: Record<string, unknown> } } | undefined)?.tools?.modes
  if (modes === undefined || typeof modes !== "object" || Array.isArray(modes)) return undefined
  const out: Record<string, ToolModeSetting> = {}
  for (const [target, raw] of Object.entries(modes)) {
    if (!isToolModeSetting(raw)) continue
    // The deprecated alias normalizes on read; it is never stored back.
    const { mode, ...rest } = raw
    out[target] = mode === "human" ? { ...rest, mode: "approve", approver: "human" } : { ...rest, mode }
  }
  return out
}

/**
 * True when `value` is a target id this surface accepts: an `app:<appId>/<toolId>`,
 * `action:<id>` or `policy:<id>` id from the shared grammar (`permissions/target-id.ts`),
 * or the bare `<alias>/<tool>` id of an imported MCP tool (the imported-call
 * guard reads the table for it). The grammar also knows `harness:` and
 * `workflow:` and the unprefixed native shape, but no call site produces those
 * yet, so a pin on one is refused rather than stored and never read.
 */
export function isToolModeTarget(value: string): boolean {
  const parsed = parseTargetId(value)
  return parsed !== undefined && (parsed.space === "app" || parsed.space === "action" || parsed.space === "policy" || parsed.space === "imported")
}

/** True when `value` is one of the three writable modes. */
export function isToolExecutionMode(value: unknown): value is ToolExecutionMode {
  return value === "auto" || value === "approve" || value === "bypass"
}

/**
 * True when `value` is a well-formed settings line (mode first, hints after).
 * A `human` mode reads as the deprecated alias of `approve` with approver
 * `human`; an `approver` on `auto` or `bypass` is refused, as on the write
 * surfaces.
 */
export function isToolModeSetting(value: unknown): value is StoredToolModeSetting {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const line = value as Record<string, unknown>
  if (line.mode !== "human" && !isToolExecutionMode(line.mode)) return false
  if (line.approver !== undefined && line.mode !== "approve") return false
  if (line.approver !== undefined && !isToolApprover(line.approver)) return false
  if (line.channels !== undefined && !(Array.isArray(line.channels) && line.channels.every(c => typeof c === "string" && c.trim() !== ""))) return false
  if (line.urgency !== undefined && line.urgency !== "low" && line.urgency !== "normal" && line.urgency !== "high") return false
  if (line.ttlMs !== undefined && (typeof line.ttlMs !== "number" || !Number.isInteger(line.ttlMs) || line.ttlMs <= 0)) return false
  if (line.onUndelivered !== undefined && line.onUndelivered !== "drop" && line.onUndelivered !== "hold") return false
  return true
}

/** True when `value` is one of the three approvers. */
export function isToolApprover(value: unknown): value is ToolApprover {
  return value === "human" || value === "agent" || value === "any"
}

let installed: ToolModeResolver | undefined

/** Install a host's per-call resolver. Undefined = the config-backed default. */
export function installToolModes(resolver: ToolModeResolver | undefined): void {
  installed = resolver
}

export function installedToolModes(): ToolModeResolver | undefined {
  return installed
}

/**
 * Resolve the mode for one call through the caller's resolver, else the
 * daemon's installed one, else the config's `tools.modes` record, and journal
 * the applied mode and its source. A mode a user pinned, or one that asks for
 * an approval or a bypass, is logged on every call. The common case, the
 * tool's own `auto` default, is logged once per tool per process: a panel that
 * polls its read tools would otherwise write the same line every few seconds.
 * A call nothing resolves for falls back to the tool's own class or the
 * approval policy's answer further down, and a call nothing permits is
 * refused there, its error the record.
 */
export async function authorizeToolMode(
  opts: { mode?: ToolModeResolver; log?: (line: string) => void } | undefined,
  input: ToolModeResolverInput,
): Promise<ResolvedToolMode | undefined> {
  let resolved: ResolvedToolMode | undefined
  if (opts?.mode !== undefined) resolved = await opts.mode(input)
  else resolved = await (installedToolModes() ?? defaultToolModesResolver)(input)
  if (resolved !== undefined) {
    const line = `[tool-mode] mode=${resolved.mode} source=${resolved.source} tool=app:${input.appId}/${input.toolId}`
    if (shouldLogToolMode(resolved, line)) {
      const log = opts?.log ?? ((l: string) => console.log(l))
      log(line)
    }
  }
  return resolved
}

/** Bound on the remembered default lines; past it the set starts over. */
const LOGGED_DEFAULTS_MAX = 2048
const loggedDefaults = new Set<string>()

function shouldLogToolMode(resolved: ResolvedToolMode, line: string): boolean {
  if (resolved.source !== "app-default" || resolved.mode !== "auto") return true
  if (loggedDefaults.has(line)) return false
  if (loggedDefaults.size >= LOGGED_DEFAULTS_MAX) loggedDefaults.clear()
  loggedDefaults.add(line)
  return true
}

/** The config-backed resolution: the same record `tool_modes_set` writes. */
async function defaultToolModesResolver(input: ToolModeResolverInput): Promise<ResolvedToolMode | undefined> {
  const cfg = await loadConfig().catch(() => undefined)
  if (cfg === undefined) return undefined
  // The same priority the injected resolver applies: a pin on the tool beats
  // a pin on the action, which beats the tool's own declared default.
  return resolveToolExecutionMode(toolModesFromConfig(cfg), input)
}
