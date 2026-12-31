/**
 * `config_get` / `config_set` — the one MCP (+ HTTP) surface for reading and
 * writing `~/.agentproto/config.json`, built on the zod schema + key
 * registry `config-schema.ts` (PR-1) declared. See
 * `.plans/agentproto-config/PLAN.md` PR-2.
 *
 * `config_get` reports, per registered key: the raw file `value`, the
 * `effective` value actually in force (env > config > registry default,
 * using the SAME resolvers the daemon itself uses where one exists —
 * `loadWorktreeIsolation`, `loadSpawnAttach`, `loadSpawnDedupe`,
 * `resolveAttentionDelaySec`, `loadProvenanceWrapGh`,
 * `loadAgentsMdInlineMaxKb`), and — for a `restart`-class key — whether the
 * file has changed since the daemon booted (`pendingRestart`, computed
 * against the BOOT SNAPSHOT captured once in `index.ts`, never re-read).
 *
 * `config_set` writes exactly one key through the registry's allowlist:
 * rejects an unknown key or a non-`writable` one (secret / lockout fields —
 * see `config-schema.ts`'s `CONFIG_KEYS` docs), type-validates the value,
 * then validates the WHOLE resulting config before saving, optionally
 * gated by an optimistic-concurrency `revision` (sha256 of the file bytes).
 * It never restarts anything — it only reports whether the daemon needs
 * one (`applied: "restart-required"`) and whether an env var already
 * shadows the write (`shadowedByEnv`).
 *
 * Registered on the root `/mcp` server only (see `index.ts`) — NOT added to
 * `DEFAULT_ORCHESTRATOR_TOOLS` (`orchestrator-gateway.ts`), so a scoped
 * child orchestrator can never reconfigure the daemon it runs on.
 */

import { createHash } from "node:crypto"
import { promises as fs, readFileSync } from "node:fs"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { credentialIdentity } from "@agentproto/auth"

import {
  loadConfig,
  loadConfigStrict,
  ConfigUnreadableError,
  saveConfig,
  getConfigKey,
  setConfigKey,
  CONFIG_FILE_PATH,
  type AgentprotoConfig,
} from "./config.js"
import { withConfigLock, ConfigLockError } from "./config-lock.js"
import { InvalidLinkPolicyWriteError } from "./save-config.js"
import { ConfigChangedError } from "./update-config.js"
import {
  CONFIG_KEYS,
  findConfigKey,
  redactSecretFields,
  validateConfig,
  validateConfigKeyType,
  type ConfigKeyEntry,
  type ConfigKeySection,
} from "./config-schema.js"
import {
  loadWorktreeIsolation,
  parseWorktreeIsolationMode,
  parseSharedCheckoutPolicy,
  loadSharedCheckoutPolicy,
} from "../git/isolation.js"
import { WORKTREE_ISOLATION_ENV, WORKTREE_SHARED_CHECKOUT_ENV } from "../config-constants/worktree-isolation.js"
import { loadSpawnAttach, parseSpawnAttachMode } from "../spawn/attach.js"
import { registerToolModeTools } from "../tool-mode/mcp-tools.js"
import { registerApprovalRoutingTools } from "../approvals/routing-tools.js"
import { SPAWN_ATTACH_ENV } from "../config-constants/spawn-attach.js"
import { loadSpawnDedupe, parseSpawnDedupeMode } from "../spawn/dedupe.js"
import { SPAWN_DEDUPE_ENV } from "../config-constants/spawn-dedupe.js"
import { resolveAttentionDelaySec } from "../sessions/presence.js"
import { ATTENTION_DELAY_ENV } from "../sessions/status.js"
import {
  parseBool,
  parseCellSize,
  parseName,
  parseQueryMode,
  TERMINAL_CELL_SIZE_ENV,
  TERMINAL_GRAPHICS_ENV,
  TERMINAL_NAME_ENV,
  TERMINAL_QUERIES_ENV,
} from "../terminal-query-responder.js"
import { loadProvenanceWrapGh, parseWrapGh } from "../git/provenance-shim.js"
import { PROVENANCE_WRAP_GH_ENV } from "../config-constants/gh-provenance.js"
import { loadAgentsMdInlineMaxKb } from "../agents-md.js"
import type { RuntimeEvents } from "../events.js"
import { unknownModelRoleIds } from "../model-roles.js"

/** Boot-computed values for the four `daemon.*` restart-class knobs whose
 *  actual env>config>default resolution happens CLI-side (`serve.ts`'s
 *  `resolveIdleReapAfterMs` & co.) before `createGateway` ever runs — the
 *  runtime layer never re-implements that resolution, it just reports the
 *  number the daemon actually booted with (same values fed to
 *  `daemon_health` / `GET /health`). Keyed by the registry's own dotted
 *  path so `describeKey` can look one up generically. */
export interface BootDaemonKnobs {
  "daemon.idleReapAfterMs"?: number
  "daemon.sandboxIdleReapAfterMs"?: number
  "daemon.crashDetectIntervalMs"?: number
  "daemon.restartSweepIntervalMs"?: number
  "daemon.turnStallAfterMs"?: number
}

export interface ConfigToolsDeps {
  /** Defaults to the real `loadConfig` — tests inject a stub bound to a
   *  temp-dir path so nothing here ever touches the real `~/.agentproto`. */
  loadCfg?: () => Promise<AgentprotoConfig>
  /** Defaults to the real `saveConfig`. */
  saveCfg?: (next: AgentprotoConfig) => Promise<void>
  /** Defaults to `CONFIG_FILE_PATH()` — the path `revision` is hashed from
   *  and the value returned as `config_get`'s top-level `path`. */
  configPath?: () => string
  /** The config the daemon booted with, captured ONCE in `index.ts` where
   *  `daemonConfig` is loaded — never re-read at call time. This is the
   *  baseline `pendingRestart` compares the live file against for every
   *  `apply: "restart"` key. */
  bootConfig: AgentprotoConfig
  /** The daemon-wide event bus `config:changed` is emitted on. */
  events: RuntimeEvents
  /** See {@link BootDaemonKnobs}. Omitted in a host that doesn't wire the
   *  four idle-reap/crash-detect/restart-sweep/turn-stall knobs (tests) —
   *  those four keys then fall back to the generic boot-value-or-default
   *  rule like every other `restart`-class key. */
  bootDaemonKnobs?: BootDaemonKnobs
}

export interface ConfigKeySecretDescriptor {
  set: boolean
  fingerprint?: string
  last4?: string
}

/** Every shape `deriveValueType` reports. `"integer"` is a `number` schema
 *  whose zod checks declare a whole-number format (`.int()`); plain
 *  `"number"` otherwise. `"string[]"` is specifically an array of strings
 *  (the only array shape any registry entry uses); any other array, or a
 *  schema shape not recognized below, falls back to `"unknown"` rather than
 *  guessing. */
export type ConfigKeyValueType =
  | "boolean"
  | "number"
  | "integer"
  | "string"
  | "enum"
  | "string[]"
  | "object"
  | "unknown"

export interface ConfigKeyValueTypeInfo {
  valueType: ConfigKeyValueType
  /** Present only when `valueType` is `"enum"` — the allowed values. */
  enum?: string[]
  /** Present only when the (unwrapped) number schema declares a lower bound
   *  (`.min()`/`.gt()`). */
  min?: number
  /** Present only when the (unwrapped) number schema declares an upper
   *  bound (`.max()`/`.lt()`). */
  max?: number
}

export interface ConfigKeyDescriptor {
  path: string
  value: unknown
  effective: unknown
  source: "env" | "config" | "default"
  envOverride?: string
  apply: "hot" | "restart"
  pendingRestart: boolean
  writable: boolean
  /** Present only for `secret: true` registry entries. A scalar secret
   *  (`daemon.authToken`, `tunnel.token`, `defaults.adapters.*.auth.{token,
   *  apiKey}`) reports `{ set, fingerprint?, last4? }` computed from the
   *  EFFECTIVE value via `credentialIdentity` — never the secret itself.
   *  An env-map secret (`acpAgents.*.env`, `terminalPresets.*.env`) reports
   *  one `{ set }` per key instead, since there's no single value to
   *  fingerprint. */
  secret?: ConfigKeySecretDescriptor | Record<string, { set: boolean }>
  /** Registry metadata (`config-schema.ts`'s `ConfigKeyEntry`), copied
   *  through so a UI (the `@agentproto/config` app's editor, PR-7) can
   *  render a typed control without keeping its own copy of the registry. */
  label: string
  help: string
  section: ConfigKeySection
  /** The registry's declared default, when it has one — redacted through
   *  the same deep redaction as `value`/`effective` (moot for every default
   *  today, since no secret entry declares one, but kept generic in case a
   *  future one does). */
  default?: unknown
  /** Value-shape hint derived from the registry entry's own zod schema —
   *  see {@link ConfigKeyValueTypeInfo} and {@link deriveValueType}. */
  valueType: ConfigKeyValueType
  enum?: string[]
  min?: number
  max?: number
  /** Present on a deprecated alias key (`defaults.adapters.*`,
   *  `daemon.adapterCacheRetentionDays`): the canonical path and the dated
   *  deprecation line. */
  deprecated?: { replacedBy: string; message: string }
}

/** The deprecated spelling a canonical harness key falls back to when it is
 *  unset in the file (`defaults.harnesses.*` → `defaults.adapters.*`,
 *  `daemon.harnessCacheRetentionDays` → `daemon.adapterCacheRetentionDays`). */
function legacyHarnessPath(path: string): string | undefined {
  if (path.startsWith("defaults.harnesses.")) return "defaults.adapters." + path.slice("defaults.harnesses.".length)
  if (path === "daemon.harnessCacheRetentionDays") return "daemon.adapterCacheRetentionDays"
  return undefined
}

export interface ConfigGetInput {
  keys?: string[]
  section?: ConfigKeySection
}

export interface ConfigGetOutput {
  revision: string
  path: string
  keys: ConfigKeyDescriptor[]
}

export interface ConfigSetInput {
  key: string
  value?: unknown
  unset?: boolean
  revision?: string
}

export type ConfigSetErrorCode =
  | "invalid_input"
  | "operator_only"
  | "unknown_key"
  | "not_writable"
  | "invalid_value"
  | "invalid_config"
  | "stale_revision"
  | "write_failed"

export type ConfigSetResult =
  | {
      ok: true
      key: string
      applied: "hot" | "restart-required"
      shadowedByEnv?: string
      revision: string
      /** Non-blocking notes about the write that was accepted anyway — today:
       *  a `models.<role>` id the model catalog doesn't know. */
      warnings?: string[]
    }
  | {
      ok: false
      error: ConfigSetErrorCode
      message: string
      /** Only set for `stale_revision` — the file's CURRENT revision, so a
       *  caller can re-fetch and retry. */
      revision?: string
    }

/** Who is writing (AIP-46 §Operator-only configuration): the leaf module
 *  `principal.ts` owns the shape and the session-principal check; this file
 *  re-exports them for its importers. */
import { isSessionPrincipal, type ConfigWriteCaller } from "./principal.js"
import { currentCallerProof } from "../operator-proof/context.js"
import { touchesAnonymousOperator, touchesDeviceSpawnAllow, touchesPublicAddress } from "../operator-proof/config-key.js"
import { noteAnonymousOperatorChange } from "../operator-proof/policy.js"
export { isSessionPrincipal } from "./principal.js"
export type { ConfigWriteCaller } from "./principal.js"

/** The keys only the operator may write: who may message or drive whom, and
 *  the identity mode. An ancestor of one of them is protected too, since a
 *  write there would rewrite it. This is a write policy on the loopback trust
 *  model, not an authentication boundary: a session that omits both its token
 *  and its caller claim is indistinguishable from the operator. */
const OPERATOR_ONLY_KEYS = [
  "defaults.messaging",
  "defaults.identity",
  "defaults.tasks.operatorDelegates",
  "defaults.tasks.steward",
  "defaults.permissionGrants",
  "approvals.grants",
  // Whether a launcher's explicit tool refusals bind the sessions it starts: a session must not be able to lower it.
  "tools.inheritDeny",
  // Whether app_call accepts an app that only declares who it is: a session must not be able to lower it.
  "tools.appCallDeclared",
  // Listing is NOT the proof: a rule is only trusted once a proven human sealed
  // it (approvals/rules/seal.ts); anything written here or by hand is read as
  // unsealed and can only tighten.
  "approvals.rules",
] as const

export function isOperatorOnlyConfigKey(key: string): boolean {
  return OPERATOR_ONLY_KEYS.some(p => key === p || key.startsWith(`${p}.`) || p.startsWith(`${key}.`))
}

// ── env-override parsing, keyed by env var name ──
//
// Mirrors each module's own precedence rule (env > config > default) just
// enough to LABEL `source`/`envOverride` for observability — the actual
// runtime behaviour these knobs drive is unchanged and unaffected by this
// file. For a key with a real runtime resolver (`HOT_RESOLVERS` below) the
// resolver itself is called for `effective`; this map is only consulted to
// decide whether that effective value should be labelled "env".

function parseFiniteInt(raw: string): number | undefined {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : undefined
}

function parsePositiveInt(raw: string): number | undefined {
  const n = parseFiniteInt(raw)
  return n !== undefined && n > 0 ? n : undefined
}

function parseNonEmptyString(raw: string): string | undefined {
  return raw.length > 0 ? raw : undefined
}

const ENV_PARSERS: Record<string, (raw: string) => unknown> = {
  [WORKTREE_ISOLATION_ENV]: parseWorktreeIsolationMode,
  [WORKTREE_SHARED_CHECKOUT_ENV]: parseSharedCheckoutPolicy,
  [SPAWN_ATTACH_ENV]: parseSpawnAttachMode,
  [SPAWN_DEDUPE_ENV]: parseSpawnDedupeMode,
  [PROVENANCE_WRAP_GH_ENV]: raw => parseWrapGh(raw),
  [ATTENTION_DELAY_ENV]: raw => {
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : undefined
  },
  [TERMINAL_QUERIES_ENV]: parseQueryMode,
  [TERMINAL_GRAPHICS_ENV]: parseBool,
  // Same "<w>x<h>" string form as the config value, once validated.
  [TERMINAL_CELL_SIZE_ENV]: raw => {
    const cell = parseCellSize(raw)
    return cell ? `${cell.width}x${cell.height}` : undefined
  },
  [TERMINAL_NAME_ENV]: parseName,
  AGENTPROTO_TOKEN: parseNonEmptyString,
  AGENTPROTO_WORKTREES_ROOT: parseNonEmptyString,
  AGENTPROTO_IDLE_REAP_AFTER_MS: parsePositiveInt,
  // `0` is meaningful here (sandbox reap off), unlike the opt-in sibling above.
  AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS: parseFiniteInt,
  AGENTPROTO_CRASH_DETECT_INTERVAL_MS: parseFiniteInt,
  AGENTPROTO_RESTART_SWEEP_INTERVAL_MS: parsePositiveInt,
  AGENTPROTO_TURN_STALL_AFTER_MS: parseFiniteInt,
}

/** Registry-template path (NOT a concrete wildcard-expanded one — none of
 *  these entries are wildcarded) → the runtime's own resolver, called with
 *  the live `loadCfg` so it folds in env precedence exactly as the real
 *  spawn/session-presence/gh-shim/agents-md code paths do. Every entry here
 *  is `apply: "hot"`. */
const HOT_RESOLVERS: Record<string, (loadCfg: () => Promise<AgentprotoConfig>) => Promise<unknown>> = {
  "worktrees.isolation": loadWorktreeIsolation,
  "worktrees.sharedCheckout": loadSharedCheckoutPolicy,
  "spawn.attach": loadSpawnAttach,
  "spawn.dedupe": loadSpawnDedupe,
  "sessions.attentionDelaySec": resolveAttentionDelaySec,
  "provenance.wrapGh": loadProvenanceWrapGh,
  "agentsMd.inlineMaxKb": loadAgentsMdInlineMaxKb,
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

async function computeRevision(path: string): Promise<string> {
  try {
    const raw = await fs.readFile(path, "utf8")
    return createHash("sha256").update(raw, "utf8").digest("hex")
  } catch {
    return ""
  }
}

/** Expand one registry entry into every CONCRETE dotted path present in
 *  `cfg` — a non-wildcard entry expands to itself; a wildcarded one (the
 *  `*` stands in for a record's dynamic key, e.g. `acpAgents.*.bin`)
 *  expands to one path per key ACTUALLY PRESENT in the file's record at
 *  that position, never an invented one. */
function expandEntry(entry: ConfigKeyEntry, cfg: AgentprotoConfig): string[] {
  const segs = entry.path.split(".")
  const starIdx = segs.indexOf("*")
  if (starIdx === -1) return [entry.path]
  const prefixSegs = segs.slice(0, starIdx)
  const suffixSegs = segs.slice(starIdx + 1)
  const parent = prefixSegs.length > 0 ? getConfigKey(cfg, prefixSegs.join(".")) : cfg
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return []
  return Object.keys(parent as Record<string, unknown>).map(key =>
    [...prefixSegs, key, ...suffixSegs].join("."),
  )
}

/** Resolve `{ keys?, section? }` into the concrete `(entry, path)` pairs to
 *  describe. No filter ⇒ every registry key, wildcards expanded against
 *  `cfg`. A filter entry containing `*` is matched against a template's
 *  OWN path and expanded the same way; a concrete filter entry is matched
 *  via `findConfigKey` (which already resolves a wildcard template) and
 *  returned as that ONE path, not every sibling. */
function resolveRequestedPaths(
  keys: string[] | undefined,
  section: ConfigKeySection | undefined,
  cfg: AgentprotoConfig,
): Array<{ entry: ConfigKeyEntry; path: string }> {
  const templates = CONFIG_KEYS.filter(e => !section || e.section === section)
  const out: Array<{ entry: ConfigKeyEntry; path: string }> = []
  const seen = new Set<string>()

  const add = (entry: ConfigKeyEntry, path: string) => {
    if (seen.has(path)) return
    seen.add(path)
    out.push({ entry, path })
  }

  if (!keys || keys.length === 0) {
    for (const entry of templates) {
      for (const path of expandEntry(entry, cfg)) add(entry, path)
    }
    return out
  }

  for (const key of keys) {
    if (key.includes("*")) {
      const entry = templates.find(e => e.path === key)
      if (!entry) continue
      for (const path of expandEntry(entry, cfg)) add(entry, path)
    } else {
      const entry = findConfigKey(key)
      if (!entry) continue
      if (section && entry.section !== section) continue
      add(entry, key)
    }
  }
  return out
}

/** Compute the enriched `secret` block from an EFFECTIVE value — never the
 *  raw file value, since `effective` is what the daemon actually uses
 *  (e.g. an env-shadowed `tunnel.token`). Scalar ⇒ `credentialIdentity`
 *  (fingerprint + last4, same helper `auth_profile_list` uses); an
 *  object (env map) ⇒ one `{ set }` per key, no fingerprint. */
function describeSecret(value: unknown): ConfigKeyDescriptor["secret"] {
  if (value === undefined) return { set: false }
  if (typeof value === "string") {
    if (value.length === 0) return { set: false }
    return { set: true, ...credentialIdentity(value) }
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        { set: typeof v === "string" && v.length > 0 },
      ]),
    )
  }
  return { set: true }
}

/**
 * Every secret registry leaf's path SUFFIX (the segments after its last `*`,
 * or the whole path when it has none) — e.g. `daemon.authToken` -> `["daemon",
 * "authToken"]`, `tunnel.token` -> `["tunnel", "token"]`,
 * `defaults.adapters.*.auth.token` -> `["auth", "token"]`, `acpAgents.*.env` ->
 * `["env"]`. Derived from `CONFIG_KEYS` (never hardcoded) so a future secret
 * leaf is covered automatically. Computed once at module load — `CONFIG_KEYS`
 * is a fixed `readonly` array.
 */
const SECRET_PATH_SUFFIXES: readonly string[][] = CONFIG_KEYS.filter(e => e.secret === true).map(e => {
  const segs = e.path.split(".")
  const starIdx = segs.lastIndexOf("*")
  return starIdx === -1 ? segs : segs.slice(starIdx + 1)
})

/** True when `pathSegments` ENDS WITH one of {@link SECRET_PATH_SUFFIXES} —
 *  matched regardless of how deep it's nested (so `profiles.alpha.tunnel.
 *  token` matches the `tunnel.token` suffix exactly like the top-level
 *  `tunnel.token` key itself does). */
function matchesSecretSuffix(pathSegments: readonly string[]): boolean {
  return SECRET_PATH_SUFFIXES.some(
    suffix =>
      pathSegments.length >= suffix.length &&
      suffix.every((seg, i) => pathSegments[pathSegments.length - suffix.length + i] === seg),
  )
}

/**
 * Recursively redact any nested field whose path matches a secret registry
 * leaf's suffix, not just a value living directly at a `secret: true`
 * registry path. Needed because a `writable: false` CONTAINER key that isn't
 * itself marked `secret` (e.g. `profiles`, a record of per-profile
 * daemon/tunnel overrides) can still nest a REAL secret leaf arbitrarily
 * deep (`profiles.<name>.tunnel.token`, `profiles.<name>.daemon.authToken`) —
 * without this, a caller with a valid session token (the only gate on
 * `GET /config`) would get the raw secret back regardless. Applied
 * unconditionally to every key's `value`/
 * `effective`: a value with no nested secret round-trips unchanged, and an
 * object with no secret-shaped field (`defaults.adapters.*.options`, a plain
 * `acpAgents` field) is walked harmlessly. Arrays are returned as-is — no
 * schema here nests a secret leaf inside an array. */
function redactSecretsDeep(pathSegments: readonly string[], value: unknown): unknown {
  if (matchesSecretSuffix(pathSegments)) {
    return describeSecret(value)
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => [
      key,
      redactSecretsDeep([...pathSegments, key], v),
    ]),
  )
}

function redactValueAtPath(path: string, value: unknown): unknown {
  const fields = findConfigKey(path)?.secretFields
  const deep = redactSecretsDeep(path.split("."), value)
  return fields ? redactSecretFields(deep, fields) : deep
}

/** Just enough of zod v4's internal `_def` shape to derive a value-type hint
 *  — deliberately loose (every field optional) since this is read for
 *  best-effort introspection, never for validation (that's zod's own job via
 *  `entry.schema.safeParse`). Mirrors `config-schema.ts`'s own `ZodInternalDef`
 *  (kept local rather than shared/exported, since the two walk different
 *  shapes: that one only needs `object`/`record`/wrapper discriminants to
 *  enumerate leaf PATHS; this one also needs `checks`/`entries`/`element`/
 *  `options` to derive a leaf's own VALUE shape). */
interface ZodValueTypeDef {
  type: string
  innerType?: z.ZodTypeAny
  valueType?: z.ZodTypeAny
  element?: z.ZodTypeAny
  options?: z.ZodTypeAny[]
  entries?: Record<string, unknown>
  values?: unknown[]
  checks?: Array<{ _zod?: { def?: { check?: string; value?: number; format?: string } } }>
}

function valueTypeDefOf(schema: z.ZodTypeAny): ZodValueTypeDef {
  return (schema as unknown as { _def: ZodValueTypeDef })._def
}

/** Unwrap optional/nullable/default wrappers so the switch below sees the
 *  real leaf discriminant underneath — same unwrap set as `config-schema.ts`'s
 *  `unwrapForWalk`. */
function unwrapForValueType(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema
  let def = valueTypeDefOf(current)
  while (def.type === "optional" || def.type === "nullable" || def.type === "default") {
    current = def.innerType as z.ZodTypeAny
    def = valueTypeDefOf(current)
  }
  return current
}

/**
 * Derive a `config_get` row's `valueType` (+ `enum`/`min`/`max`) from the
 * registry entry's OWN zod schema — so a UI can render a typed control
 * (checkbox, number input with bounds, select, tag list, JSON blob) without
 * keeping its own copy of the registry. Best-effort: an unrecognized schema
 * shape (a `union` that isn't all-literal, a nested object, an array of
 * non-strings, …) falls back to `"unknown"` rather than guessing, and this
 * NEVER throws — a schema-introspection bug here must never break
 * `config_get` itself.
 */
export function deriveValueType(schema: z.ZodTypeAny): ConfigKeyValueTypeInfo {
  try {
    const def = valueTypeDefOf(unwrapForValueType(schema))
    switch (def.type) {
      case "boolean":
        return { valueType: "boolean" }
      case "string":
        return { valueType: "string" }
      case "enum": {
        const values = def.entries ? Object.keys(def.entries) : []
        return { valueType: "enum", enum: values }
      }
      case "number": {
        let isInteger = false
        let min: number | undefined
        let max: number | undefined
        for (const check of def.checks ?? []) {
          const cdef = check._zod?.def
          if (!cdef) continue
          if (cdef.check === "number_format" && cdef.format === "safeint") isInteger = true
          if (cdef.check === "greater_than" && typeof cdef.value === "number") min = cdef.value
          if (cdef.check === "less_than" && typeof cdef.value === "number") max = cdef.value
        }
        return {
          valueType: isInteger ? "integer" : "number",
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
        }
      }
      case "array": {
        const element = def.element ? valueTypeDefOf(def.element) : undefined
        return element?.type === "string" ? { valueType: "string[]" } : { valueType: "unknown" }
      }
      case "object":
      case "record":
        return { valueType: "object" }
      case "union": {
        // Best-effort enum: a union where EVERY branch is a single-value
        // literal (e.g. `z.union([z.literal("headless"), z.literal(false)])`)
        // is treated as an enum of those (string) values. A mixed union
        // (`z.union([z.boolean(), z.object({...})])`, `defaults.mcp.
        // deferredTools`) has no single sensible control shape — "unknown".
        const options = def.options ?? []
        const literalValues = options.map(o => {
          const odef = valueTypeDefOf(o)
          return odef.type === "literal" ? odef.values?.[0] : undefined
        })
        if (options.length > 0 && literalValues.every(v => typeof v === "string")) {
          return { valueType: "enum", enum: literalValues as string[] }
        }
        return { valueType: "unknown" }
      }
      default:
        return { valueType: "unknown" }
    }
  } catch {
    return { valueType: "unknown" }
  }
}

async function describeKey(
  entry: ConfigKeyEntry,
  path: string,
  liveCfg: AgentprotoConfig,
  deps: ConfigToolsDeps,
): Promise<ConfigKeyDescriptor> {
  // A canonical harness key left unset reads its deprecated twin (the same
  // fallback the daemon applies), so `effective` reports what is in force.
  const legacyPath = legacyHarnessPath(path)
  const rawValue = getConfigKey(liveCfg, path) ?? (legacyPath ? getConfigKey(liveCfg, legacyPath) : undefined)
  const bootValue = getConfigKey(deps.bootConfig, path) ?? (legacyPath ? getConfigKey(deps.bootConfig, legacyPath) : undefined)
  const envRaw = entry.env ? process.env[entry.env] : undefined
  const envParser = entry.env ? ENV_PARSERS[entry.env] : undefined
  const envParsed = envRaw !== undefined && envParser ? envParser(envRaw) : undefined

  let effective: unknown
  let source: "env" | "config" | "default"

  if (entry.apply === "hot") {
    const resolver = HOT_RESOLVERS[entry.path]
    if (resolver) {
      effective = await resolver(() => Promise.resolve(liveCfg))
    } else {
      effective = rawValue !== undefined ? rawValue : entry.default
    }
    source = envParsed !== undefined ? "env" : rawValue !== undefined ? "config" : "default"
  } else {
    const bootKnob = deps.bootDaemonKnobs?.[path as keyof BootDaemonKnobs]
    if (bootKnob !== undefined) {
      effective = bootKnob
    } else if (envParsed !== undefined) {
      effective = envParsed
    } else {
      effective = bootValue !== undefined ? bootValue : entry.default
    }
    source = envParsed !== undefined ? "env" : bootValue !== undefined ? "config" : "default"
  }

  const envOverride = source === "env" ? entry.env : undefined
  const pendingRestart = entry.apply === "restart" ? !deepEqual(rawValue, bootValue) : false

  const isSecret = entry.secret === true
  // Deep redaction runs on EVERY key, not just ones the registry marks
  // `secret: true` — a container key like `profiles` isn't itself secret but
  // can nest one (see `redactSecretsDeep`'s doc). A value with nothing to
  // redact round-trips unchanged.
  const displayValue = redactValueAtPath(path, rawValue)
  const displayEffective = redactValueAtPath(path, effective)
  const displayDefault =
    entry.default !== undefined ? redactValueAtPath(path, entry.default) : undefined

  return {
    path,
    value: displayValue,
    effective: displayEffective,
    source,
    ...(envOverride ? { envOverride } : {}),
    apply: entry.apply,
    pendingRestart,
    writable: entry.writable,
    ...(isSecret ? { secret: describeSecret(effective) } : {}),
    label: entry.label,
    help: entry.help,
    section: entry.section,
    ...(displayDefault !== undefined ? { default: displayDefault } : {}),
    ...deriveValueType(entry.schema),
    ...(entry.deprecated ? { deprecated: entry.deprecated } : {}),
  }
}

export async function configGet(
  input: ConfigGetInput,
  deps: ConfigToolsDeps,
): Promise<ConfigGetOutput> {
  const loadCfg = deps.loadCfg ?? loadConfig
  const path = deps.configPath ? deps.configPath() : CONFIG_FILE_PATH()
  const liveCfg = await loadCfg()
  const revision = await computeRevision(path)
  const requested = resolveRequestedPaths(input.keys, input.section, liveCfg)
  const keys = await Promise.all(
    requested.map(({ entry, path: p }) => describeKey(entry, p, liveCfg, deps)),
  )
  return { revision, path, keys }
}

export async function configSet(
  input: ConfigSetInput,
  deps: ConfigToolsDeps,
  caller?: ConfigWriteCaller,
): Promise<ConfigSetResult> {
  // The real write runs under the configuration lock (`config/config-lock.ts`), taken by the writers listed in docs/reference/phone-connect-owner-access.md,
  // so it never lands on top of a revoke or a slot swap that finished between its read and its write; the commit also checks the file still holds
  // the bytes read (an editor does not take the lock). A test that injects its own `saveCfg` has no real file to lock.
  if (deps.saveCfg !== undefined) return configSetUnlocked(input, deps, caller)
  const path = deps.configPath ? deps.configPath() : CONFIG_FILE_PATH()
  try {
    return await withConfigLock(path, () => configSetUnlocked(input, deps, caller))
  } catch (err) {
    if (err instanceof InvalidLinkPolicyWriteError) return { ok: false, error: "invalid_config", message: `config_set: ${err.message}` }
    if (err instanceof ConfigLockError || err instanceof ConfigChangedError) return { ok: false, error: "write_failed", message: `config_set: ${err.message}` }
    throw err
  }
}

async function configSetUnlocked(
  input: ConfigSetInput,
  deps: ConfigToolsDeps,
  caller?: ConfigWriteCaller,
): Promise<ConfigSetResult> {
  // The write starts from the file read strictly: one that cannot be read is refused, never rewritten from `{}`.
  const path = deps.configPath ? deps.configPath() : CONFIG_FILE_PATH()
  // Without an injected path (the daemon) the default file, exactly as before (`saveConfig` with no path also prepares the default home).
  const defaultPath = deps.configPath ? path : undefined
  // The bytes the write starts from, taken just before the read: the commit is refused if the file holds anything else by then.
  let readBytes: string | null | undefined
  const loadCfg = deps.loadCfg ?? (() => loadConfigStrict(defaultPath, { forWrite: true }))
  const saveCfg = deps.saveCfg ?? (async (next: AgentprotoConfig) => {
    let committed = readBytes === undefined
    await saveConfig(next, defaultPath, {
      commitIf: () => {
        if (readBytes === undefined) return true
        try {
          committed = readFileSync(path, "utf8") === readBytes
        } catch (error) {
          committed = readBytes === null && (error as NodeJS.ErrnoException).code === "ENOENT"
        }
        return committed
      },
    })
    if (!committed) throw new ConfigChangedError()
  })

  const hasValue = input.value !== undefined
  const wantsUnset = input.unset === true
  if (hasValue === wantsUnset) {
    return {
      ok: false,
      error: "invalid_input",
      message: "config_set: give exactly one of `value` or `unset: true`.",
    }
  }

  // Who may enter, and by which door, is the operator's hand edit: nothing under `access` is written here, whatever the caller or a later key entry.
  if (input.key === "access" || input.key.startsWith("access.")) {
    return { ok: false, error: "not_writable", message: `config_set: "${input.key}" is not writable (who may enter; edit ~/.agentproto/config.json by hand).` }
  }

  if (isOperatorOnlyConfigKey(input.key) && isSessionPrincipal(caller)) {
    return {
      ok: false,
      error: "operator_only",
      message: `config_set: "${input.key}" decides messaging, delegation or identity; only the operator may change it, not a session.`,
    }
  }

  // The setting that removes anonymous operator rights is changed by a call that proves the operator,
  // whatever the value: the key, an ancestor that would rewrite it, and its removal.
  if (
    ((touchesAnonymousOperator(input.key) || touchesPublicAddress(input.key) || touchesDeviceSpawnAllow(input.key)) &&
      currentCallerProof()?.kind !== "operator") ||
    (touchesDeviceSpawnAllow(input.key) && isSessionPrincipal(caller))
  ) {
    return {
      ok: false,
      error: "operator_only",
      message: `config_set: "${input.key}" can only be changed by a call that carries the operator proof (use the up-to-date agentproto CLI or MCP bridge; \`agentproto operator-credential status\`).`,
    }
  }

  const entry = findConfigKey(input.key)
  if (!entry) {
    return {
      ok: false,
      error: "unknown_key",
      message: `config_set: "${input.key}" is not a known config key.`,
    }
  }
  if (!entry.writable) {
    return {
      ok: false,
      error: "not_writable",
      message: `config_set: "${input.key}" is not writable (${
        entry.secret ? "secret; set it via the CLI/auth profiles" : "lockout; edit ~/.agentproto/config.json by hand"
      }).`,
    }
  }

  const newValue = wantsUnset ? undefined : input.value
  if (!wantsUnset) {
    const validation = validateConfigKeyType(input.key, newValue)
    if (!validation.ok) {
      return { ok: false, error: "invalid_value", message: `config_set: ${validation.error}` }
    }
  }

  const currentRevision = await computeRevision(path)
  if (input.revision !== undefined && input.revision !== currentRevision) {
    return {
      ok: false,
      error: "stale_revision",
      message: "config_set: the config file changed since this revision was read.",
      revision: currentRevision,
    }
  }

  let liveCfg: AgentprotoConfig
  try {
    if (deps.saveCfg === undefined) {
      try {
        readBytes = readFileSync(path, "utf8")
      } catch (error) {
        readBytes = (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined
      }
    }
    liveCfg = await loadCfg()
  } catch (err) {
    if (err instanceof ConfigUnreadableError) return { ok: false, error: "invalid_config", message: `config_set: ${err.message}` }
    throw err
  }
  const next = setConfigKey(liveCfg, input.key, newValue)
  const wholeValidation = validateConfig(next)
  if (!wholeValidation.ok) {
    // A live file can already carry an unrelated pre-existing schema issue
    // (a legacy hand-edit, a field a prior daemon version wrote) — that must
    // never block every future write to every OTHER key. Only an issue this
    // write itself INTRODUCES (absent from `liveCfg`'s own validation) is
    // rejected; a pre-existing issue that survives unrelated is left alone,
    // same as `loadConfig`'s own tolerant-boot stance.
    const beforeIssues = new Set(validateConfig(liveCfg).issues)
    const newIssues = wholeValidation.issues.filter(issue => !beforeIssues.has(issue))
    if (newIssues.length > 0) {
      return {
        ok: false,
        error: "invalid_config",
        message: `config_set: resulting config would be invalid: ${newIssues.join("; ")}`,
      }
    }
  }

  await saveCfg(next)
  if (touchesAnonymousOperator(input.key)) noteAnonymousOperatorChange()
  const revision = await computeRevision(path)

  const applied: "hot" | "restart-required" = entry.apply === "hot" ? "hot" : "restart-required"
  const envRaw = entry.env ? process.env[entry.env] : undefined
  const envParser = entry.env ? ENV_PARSERS[entry.env] : undefined
  const envParsed = envRaw !== undefined && envParser ? envParser(envRaw) : undefined
  const shadowedByEnv = envParsed !== undefined ? entry.env : undefined

  const warnings =
    entry.path === "models.*" && !wantsUnset
      ? unknownModelRoleIds({ [input.key.slice("models.".length)]: newValue }).map(
          u => `model "${u.model}" (role ${u.role}) is not in the model catalog — saved anyway; check the id.`,
        )
      : []

  deps.events.emit({
    type: "config:changed",
    at: new Date().toISOString(),
    keys: [input.key],
    applied,
  })
  console.log(`[runtime/config] config:changed key=${input.key} applied=${applied}`)

  return {
    ok: true,
    key: input.key,
    applied,
    ...(shadowedByEnv ? { shadowedByEnv } : {}),
    revision,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

function text(value: object): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

function errorText(message: string): {
  content: Array<{ type: "text"; text: string }>
  isError: true
} {
  return { content: [{ type: "text", text: message }], isError: true }
}

const CONFIG_SECTIONS = [
  "wallets",
  "harnesses",
  "models",
  "defaults",
  "remote",
  "daemon",
  "advanced",
] as const

export function registerConfigTools(server: McpServer, deps: ConfigToolsDeps, caller?: ConfigWriteCaller): void {
  server.tool(
    "config_get",
    "Read `~/.agentproto/config.json` over the declared key registry " +
      "(`config-schema.ts`'s `CONFIG_KEYS`). Omit both `keys` and `section` " +
      "to get EVERY registered key; a wildcarded registry entry (e.g. " +
      "`acpAgents.*.bin`) expands to one row per concrete key actually " +
      "present in the file, never an invented one. Each row reports the " +
      "raw file `value`, the `effective` value actually in force right now " +
      "(env var beats config file beats registry default, using the " +
      "daemon's own resolvers where one exists), `source` (which of those " +
      "three won), `envOverride` when an env var is shadowing the file, " +
      "`apply` (\"hot\" = takes effect on next use; \"restart\" = only " +
      "after a daemon restart), `pendingRestart` (a restart-class key " +
      "whose file value differs from what the running daemon booted " +
      "with), `writable` (whether config_set will accept a write here), " +
      "and, for a secret field, `secret: { set, fingerprint?, last4? }` " +
      "computed server-side; the credential itself is NEVER returned, by " +
      "this tool or any other. Also carries registry metadata for a UI to " +
      "render a typed control without its own copy of the registry: " +
      "`label`, `help`, `section`, `default` (when the registry has one), " +
      "and `valueType` (\"boolean\" | \"number\" | \"integer\" | \"string\" " +
      "| \"enum\" | \"string[]\" | \"object\" | \"unknown\", derived from " +
      "the key's own zod schema) plus `enum` (the allowed values, when " +
      "valueType is \"enum\") and `min`/`max` (when the number schema " +
      "declares bounds). Also returns a top-level `revision` (sha256 of " +
      "the file bytes, for `config_set`'s optimistic-concurrency " +
      "`revision`) and `path` (the config file's absolute path).",
    {
      keys: z
        .array(z.string())
        .optional()
        .describe(
          "Dotted paths to read (e.g. \"daemon.port\", \"acpAgents.*.bin\" to " +
            "expand every present agent, or a concrete \"acpAgents.myagent.bin\" " +
            "for just one). Omit for every registered key.",
        ),
      section: z
        .enum(CONFIG_SECTIONS)
        .optional()
        .describe("Keep only registry keys in this section."),
    },
    async ({ keys, section }) => {
      const result = await configGet({ keys, section }, deps)
      return text(result)
    },
  )

  server.tool(
    "config_set",
    "Write ONE key in `~/.agentproto/config.json`, allowlisted against the " +
      "key registry (`config-schema.ts`'s `CONFIG_KEYS`): an unknown key or " +
      "one marked `writable: false` (a secret field, since wallet secrets " +
      "belong in auth profiles, or a daemon lockout field that could cut " +
      "the app off from the daemon) is rejected outright, never written. " +
      "A `models.<role>` write whose model id the catalog does not know still " +
      "succeeds but returns `warnings`. " +
      "Give exactly one of `value` (type-checked against the key's own " +
      "schema, then the WHOLE resulting config is re-validated before " +
      "saving) or `unset: true` (delete the key). Pass `revision` (from a " +
      "prior `config_get`) to reject the write with `stale_revision` if " +
      "the file changed since; omit it to write unconditionally. Never " +
      "restarts anything: the result's `applied` says \"hot\" (takes " +
      "effect on next use) or \"restart-required\", and `shadowedByEnv` " +
      "names an env var that already overrides this key's file value, if " +
      "any. Emits a `config:changed` event on success. Registered on the " +
      "root /mcp server only; a scoped child orchestrator cannot call " +
      "this. A session caller cannot write `defaults.messaging.*`, " +
      "`defaults.identity.*` or `defaults.tasks.operatorDelegates` " +
      "(`operator_only`): only the operator may. " +
      "`defaults.identity.anonymousOperator`, `originAsToken`, `ingress.publicUrl` and `features.deviceSpawnAllow` require operator proof.",
    {
      key: z.string().describe("Dotted registry path, e.g. \"daemon.label\"."),
      value: z.any().optional().describe("The new value. Mutually exclusive with `unset`."),
      unset: z.boolean().optional().describe("Delete the key. Mutually exclusive with `value`."),
      revision: z
        .string()
        .optional()
        .describe("Optimistic-concurrency token from a prior config_get; omit to write unconditionally."),
    },
    async ({ key, value, unset, revision }) => {
      const result = await configSet({ key, value, unset, revision }, deps, caller)
      if (!result.ok) {
        return errorText(`config_set failed [${result.error}]: ${result.message}`)
      }
      return text(result)
    },
  )

  registerToolModeTools(
    server,
    { loadCfg: deps.loadCfg, saveCfg: deps.saveCfg, configPath: deps.configPath, events: deps.events },
    caller,
  )
  // `approval_routing_explain` — the READ-ONLY introspection twin of the
  // `approvals.routing` table (approvals/routing-tools.ts). There is no MCP
  // tool that writes that table: the write route is the daemon's
  // token-gated operator HTTP route, driven by the CLI. Same root-only
  // exposure as the twins above.
  registerApprovalRoutingTools(server, { loadCfg: deps.loadCfg })
}
