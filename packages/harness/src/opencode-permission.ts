/**
 * Canonical posture → opencode `permission` config (SPEC §3.4a, risk Rw).
 *
 * opencode's ACP server advertises only its `build`/`plan` agents as session
 * modes, so a canonical posture with no native mode (`bypass`, `accept-edits`,
 * `read-only`) used to reach an opencode session as an ADVISORY system-prompt
 * preamble only — `posture: "bypass"` still showed opencode's own permission
 * prompts. This module turns those postures into a real boundary the same way
 * claude-code gets one (`permissions.defaultMode` in its isolated
 * `CLAUDE_CONFIG_DIR`): a `permission` block layered into the session's own
 * `OPENCODE_CONFIG_CONTENT` — the per-session, highest-precedence config layer
 * (deep-merged over the user's global and project config, never written to
 * them).
 *
 * Shape verified against the pinned opencode (1.18.x) bundle: `permission` is
 * `"allow"|"ask"|"deny"` or an object keyed by permission name (plus `*` and
 * arbitrary extra keys), each value an action or a `{ pattern: action }`
 * object. Rules are flattened in key order and the LAST match wins, and the
 * config-level block is merged AFTER every built-in agent's defaults — so a key
 * set here overrides opencode's own `ask` defaults (`doom_loop`,
 * `external_directory`, `*.env` reads) and the user's config for that key.
 *
 * `plan` maps to nothing here on purpose: opencode advertises a native `plan`
 * agent, which the runtime switches to via `setSessionMode` (a real boundary
 * already), and a config-level `edit: "deny"` would override that agent's own
 * allowance for writing its plan file. `default` is neutral.
 *
 * Known limits (documented, not silent): a user's per-agent
 * `agent.<name>.permission` block is merged after the config-level one and can
 * still re-introduce a prompt; `read-only` denies opencode's own mutating tools
 * (`edit`/`write`/`apply_patch`, `bash`) but not an MCP server's tools.
 */
import { existsSync, readFileSync } from "node:fs"
import { globalConfigFiles, userConfigFiles } from "./small-model.js"
import type { AgentCliSmallModel } from "./types.js"

/** opencode's well-known permission keys (1.18.x `PermissionConfig`). */
const OPENCODE_PERMISSION_KEYS = [
  "read",
  "edit",
  "glob",
  "grep",
  "list",
  "bash",
  "task",
  "external_directory",
  "todowrite",
  "question",
  "webfetch",
  "websearch",
  "lsp",
  "doom_loop",
  "skill",
] as const

type OpencodePermissionAction = "allow" | "ask" | "deny"
export type OpencodePermissionBlock = Readonly<Record<string, OpencodePermissionAction>>

/**
 * canonical posture → the `permission` block it writes. `bypass` leads with
 * `*` (catches any permission, including tool names this list doesn't know)
 * and then names every well-known key explicitly, so a user config that set
 * one of them to `ask` (or to a pattern object) is replaced rather than left
 * ahead of the wildcard.
 */
const OPENCODE_POSTURE_PERMISSIONS: Readonly<Record<string, OpencodePermissionBlock>> = {
  bypass: {
    "*": "allow",
    ...Object.fromEntries(OPENCODE_PERMISSION_KEYS.map(key => [key, "allow" as const])),
  },
  "accept-edits": { edit: "allow" },
  "read-only": { edit: "deny", bash: "deny" },
}

/** The canonical postures this module turns into a real opencode boundary. */
export const OPENCODE_SPAWN_ENFORCED_POSTURES: readonly string[] = Object.keys(
  OPENCODE_POSTURE_PERMISSIONS,
)

/**
 * The opencode `permission` block a canonical posture enforces, or `undefined`
 * when the posture has no config mapping (`default`, `plan` — see the module
 * doc — an unknown value, or none requested).
 */
export function opencodePermissionForPosture(
  posture: string | undefined,
): OpencodePermissionBlock | undefined {
  if (!posture) return undefined
  return OPENCODE_POSTURE_PERMISSIONS[posture]
}

/**
 * Layer a posture's `permission` block into an inline opencode config JSON
 * string (`OPENCODE_CONFIG_CONTENT`'s current value, possibly absent) and return
 * the new JSON. Every other config key (`instructions`, `small_model`, `mcp`, a
 * provider block) is preserved; an existing inline `permission` object keeps
 * its other keys, while each posture key is removed and re-added so it sits
 * LAST in key order (opencode's last-match-wins evaluation).
 *
 * Throws when the existing value is not a JSON object: the caller asked for a
 * permission boundary, and spawning without it would be the silent advisory
 * fallback this exists to remove.
 */
export function mergeOpencodePermission(
  prior: string | undefined,
  permission: OpencodePermissionBlock,
  envName: string,
): string {
  let inline: Record<string, unknown> = {}
  if (prior !== undefined && prior !== "") {
    let parsed: unknown
    try {
      parsed = JSON.parse(prior)
    } catch {
      parsed = undefined
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `opencode posture: ${envName} is not a JSON object, so the requested ` +
          "permission posture cannot be enforced — refusing to spawn with an advisory-only posture.",
      )
    }
    inline = parsed as Record<string, unknown>
  }
  const existing = inline.permission
  const merged: Record<string, unknown> =
    typeof existing === "string"
      ? { "*": existing }
      : existing && typeof existing === "object" && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {}
  for (const [key, action] of Object.entries(permission)) {
    delete merged[key]
    merged[key] = action
  }
  return JSON.stringify({ ...inline, permission: merged })
}

/** The tool names the daemon's ask lines may carry for OpenCode: the keys verified on 2.6.7 (see the runtime's `harness-translate/opencode.ts`) and `*`. */
const ASK_KEYS = new Set(["*", "shell", "write", "edit", "webfetch", "read", "glob", "grep", "websearch"])

/**
 * Names OpenCode answers as ONE permission (measured on 2.6.7: `bash: deny` then `shell: ask` asks, and the reverse; `edit: deny` then `write: ask` asks,
 * and the reverse; a pattern `deny` under `bash` is overridden by a later `shell: ask`). A deny on any member holds the whole family. `read`, `glob` and
 * `grep` are not one family: a deny on one left the others alone.
 */
const FAMILIES: ReadonlyArray<readonly string[]> = [["shell", "bash"], ["write", "edit", "apply_patch"]]
const familyOf = (key: string): readonly string[] => FAMILIES.find(f => f.includes(key)) ?? [key]

/** What `withOpencodeAskLines` did, for the session's fiche: which lines went in, which a `deny` of the operator kept out, and what it could not do. */
export interface OpencodeAskReport {
  /** Keys written as `ask` in the session's inline config. */
  written: string[]
  /** The keys written in each agent's own `permission` block (an agent whose block would answer after ours): a line may be written there and nowhere else. */
  agentLines: Record<string, string[]>
  /** Keys whose line is not written because a layer of the config denies them, though the layers read together do not (a nearer layer allows them): the tool is NOT refused, and our question is not asked. */
  coveredDeny: string[]
  /** Keys the operator's own `deny` keeps: the line is not written, the `deny` stays. */
  keptDeny: string[]
  /** Keys that are not verified names: not written. */
  unknownKeys: string[]
  /** Agents whose own `permission` block got our lines (they are merged after the config-level block). */
  agents: string[]
  /** Why nothing was written, when that is so: a config file that is not strict JSON (comments?) hides a possible `deny`; the inline value is not a JSON object. */
  limit?: { kind: "config-unreadable"; files: string[] } | { kind: "inline-not-json" } | { kind: "config-order-unknown"; files: string[] }
}

type Block = Record<string, unknown>
const isObject = (v: unknown): v is Block => typeof v === "object" && v !== null && !Array.isArray(v)
const asBlock = (v: unknown): Block => (typeof v === "string" ? { "*": v } : isObject(v) ? { ...v } : {})
const isDeny = (v: unknown): boolean => v === "deny" || (isObject(v) && Object.values(v).includes("deny"))

/** What each of the config files holds, read as strict JSON. A file that exists and is not a JSON object is `unreadable` (JSONC with comments, for one). */
export type OpencodeConfigRead = { file: string; value: Block; global?: true } | { file: string; unreadable: true }

/**
 * A permission key is read as a glob (measured on 2.6.7: `sh*`, `?hell` and `*ell` deny `shell`, `ba*` does not: the match is on the tool's own
 * permission name, `shell`, and `bash` is only its alias; `[s]hell` is no pattern). `*` and `?` are the only wildcards.
 */
const isGlob = (k: string): boolean => /[*?]/.test(k)
const globRe = (k: string): RegExp => new RegExp(`^${k.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`)
/** The names a glob key is tried against for this tool: the canonical name of the permission (every member for the write family, whose canonical name was not measured). */
const globTargets = (tool: string): readonly string[] => (tool === "shell" || tool === "bash" ? ["shell"] : familyOf(tool))

/** The entry `entryKey` speaks about `tool`: it names a member of the family, or it is a glob (`*` included) that matches one of its names. */
function concerns(entryKey: string, tool: string): boolean {
  if (entryKey === "*" || familyOf(tool).includes(entryKey)) return true
  return isGlob(entryKey) && globTargets(tool).some(n => globRe(entryKey).test(n))
}

/** Two keys may speak about the same tool: equal, or one is a glob that matches the other, or both are globs. */
const overlaps = (a: string, b: string): boolean => a === b || (isGlob(a) && isGlob(b)) || (isGlob(a) && globRe(a).test(b)) || (isGlob(b) && globRe(b).test(a))

/** One entry of a permission block read as OpenCode reads it: a simple value, or patterns (a pattern `*` is a simple value). */
type Fold = { patterns: Array<[string, unknown]>; reset: boolean }

/**
 * What OpenCode answers for `key` over these blocks (measured on 2.6.7): the entries of the blocks that speak about the key's family (by name, or as a
 * glob), `*` included, are folded in order, layer after layer and each layer as it is written, into one list of patterns. A simple value, or a pattern
 * `*`, starts the list again; any other pattern is taken out and put back last. A deny anywhere in the list refuses. `reset` says some entry started the
 * list again, so the blocks decide on their own (what came before no longer counts).
 */
function fold(blocks: readonly Block[], key: string): Fold {
  let patterns: Array<[string, unknown]> = []
  let reset = false
  for (const b of blocks) {
    for (const [k, v] of Object.entries(b)) {
      if (!concerns(k, key)) continue
      if (isObject(v)) {
        for (const [pat, action] of Object.entries(v)) {
          if (pat === "*") { patterns = [["*", action]]; reset = true; continue }
          patterns = patterns.filter(([p]) => p !== pat)
          patterns.push([pat, action])
        }
      } else { patterns = [["*", v]]; reset = true }
    }
  }
  return { patterns, reset }
}

const foldDenies = (f: Fold): boolean => f.patterns.some(([, a]) => a === "deny")

/** The value OpenCode applies: a simple value when only `*` is left, else the patterns. `undefined` when no entry speaks. */
function effective(blocks: readonly Block[], key: string): unknown {
  const { patterns } = fold(blocks, key)
  if (patterns.length === 0) return undefined
  if (patterns.length === 1 && patterns[0]![0] === "*") return patterns[0]![1]
  return Object.fromEntries(patterns)
}

/**
 * The operator's own `deny` holds this key: in ONE layer alone (the order of the layers can be misjudged) or in the layers read as OpenCode reads them.
 * `strongest` (the inline value, at the general level): when its own entries start the list again it decides alone, whatever the files say.
 */
function denied(layers: readonly Block[], key: string, strongest = false): boolean {
  if (strongest && layers.length > 0) {
    const last = fold([layers[layers.length - 1]!], key)
    if (last.reset) return foldDenies(last)
  }
  return layers.some(l => foldDenies(fold([l], key))) || foldDenies(fold(layers, key))
}

/** A deny some layer holds for the key that the layers read together do not apply: the key is not refused, yet our line is not written. */
function covered(layers: readonly Block[], key: string, strongest = false): boolean {
  return denied(layers, key, strongest) && !foldDenies(fold(layers, key))
}

/**
 * The entries to write so that `keys` ask, over the permission `layers` (in OpenCode's order, the strongest last): a key denied (see `denied`) is not
 * written and its deny stays, never softened; a `*` is followed by every key a layer denies, with the value OpenCode applies to its whole family
 * (`effective`, the same for each member: never the raw last value, never a deny the harness would not apply). `coveredKeys` receives the keys whose
 * line is missing though the tool is not refused.
 */
function overlay(layers: readonly Block[], keys: readonly string[], keptDeny: Set<string>, coveredKeys: Set<string> = new Set(), strongest = false): Block {
  const out: Block = {}
  for (const key of keys) {
    if (denied(layers, key, strongest)) {
      if (covered(layers, key, strongest)) coveredKeys.add(key)
      else keptDeny.add(key)
      continue
    }
    out[key] = "ask"
    if (key !== "*") continue
    // After a `*` line, in OpenCode's order (a key a later layer sets again goes last): every key a layer denies, and every entry placed after a
    // denied glob that may speak about the same tools (a glob that is denied would otherwise refuse what a later entry allowed).
    const order: string[] = []
    for (const l of layers) for (const k of Object.keys(l)) { const i = order.indexOf(k); if (i >= 0) order.splice(i, 1); order.push(k) }
    const globs: string[] = []
    for (const k of order) {
      if (k === "*") continue
      const refused = denied(layers, k, strongest)
      const after = globs.some(g => overlaps(g, k))
      if (!refused && !after) continue
      out[k] = effective(layers, k)
      if (refused && !covered(layers, k, strongest)) keptDeny.add(k)
      else coveredKeys.add(k)
      if (refused && isGlob(k)) globs.push(k)
    }
  }
  return out
}

/**
 * Layer the daemon's ask lines into an inline opencode config (`OPENCODE_CONFIG_CONTENT`'s current value) and return the new JSON with a report. No line:
 * the value is returned as it is, byte for byte. The effective `permission` is read from the config files and from the inline value; a key the operator
 * denies is not written (never softened), and an agent whose own `permission` block would answer after ours gets the same line. When a file cannot be
 * read as strict JSON, nothing is written: it may hold a `deny` we could not see, and a line over it would soften it.
 */
export function withOpencodeAskLines(
  prior: string | undefined,
  keys: readonly string[],
  files: readonly OpencodeConfigRead[],
): { env: string | undefined; report: OpencodeAskReport } {
  const report: OpencodeAskReport = { written: [], agentLines: {}, coveredDeny: [], keptDeny: [], unknownKeys: [], agents: [] }
  if (keys.length === 0) return { env: prior, report }
  const known = keys.filter(k => ASK_KEYS.has(k))
  report.unknownKeys = keys.filter(k => !ASK_KEYS.has(k))
  if (known.length === 0) return { env: prior, report }
  const unreadable = files.flatMap(f => ("unreadable" in f ? [f.file] : []))
  if (unreadable.length > 0) return { env: prior, report: { ...report, limit: { kind: "config-unreadable", files: unreadable } } }
  // The global config files are layered by OpenCode in an order that could not be established (two of them disagreed with themselves when measured, each
  // way round): when two of them speak about a key we write (their permission block or an agent's, a glob key included; with a `*` line, any key
  // that two of them both speak about), no line is written and the limit says so.
  const globalKeys = (f: OpencodeConfigRead): string[] => {
    if (!("value" in f) || f.global !== true) return []
    const out: string[] = isObject(f.value.permission) ? Object.keys(f.value.permission) : []
    if (isObject(f.value.agent)) for (const def of Object.values(f.value.agent)) if (isObject(def) && isObject(def.permission)) out.push(...Object.keys(def.permission))
    return out
  }
  const globalFiles = files.filter(f => globalKeys(f).length > 0)
  const speaks = (keys: readonly string[]): boolean => keys.some(e => known.some(k => (k === "*" ? false : concerns(e, k))))
  const carriers = known.every(k => k === "*")
    ? globalFiles.filter((f, i) => globalFiles.some((g, j) => j !== i && globalKeys(f).some(a => globalKeys(g).some(b => overlaps(a, b)))))
    : globalFiles.filter(f => speaks(globalKeys(f)) || (known.includes("*") && globalFiles.some(g => g !== f && globalKeys(f).some(a => globalKeys(g).some(b => overlaps(a, b))))))
  if (carriers.length >= 2) return { env: prior, report: { ...report, limit: { kind: "config-order-unknown", files: carriers.map(f => f.file) } } }
  let inline: Block = {}
  if (prior !== undefined && prior !== "") {
    let parsed: unknown
    try { parsed = JSON.parse(prior) } catch { parsed = undefined }
    if (!isObject(parsed)) return { env: prior, report: { ...report, limit: { kind: "inline-not-json" } } }
    inline = parsed
  }
  // The layers, the weakest first: the files in OpenCode's order, the inline value on top.
  const layers = [...files.flatMap(f => ("value" in f ? [f.value] : [])), inline]
  const effectiveAgents = new Map<string, Block>()
  const permLayers: Block[] = []
  const agentLayers = new Map<string, Block[]>()
  for (const layer of layers) {
    if (layer.permission !== undefined) { const b = asBlock(layer.permission); permLayers.push(b) }
    if (isObject(layer.agent)) {
      for (const [name, def] of Object.entries(layer.agent)) {
        if (isObject(def) && def.permission !== undefined) {
          const b = asBlock(def.permission)
          effectiveAgents.set(name, { ...(effectiveAgents.get(name) ?? {}), ...b })
          agentLayers.set(name, [...(agentLayers.get(name) ?? []), b])
        }
      }
    }
  }
  const kept = new Set<string>()
  const coveredKeys = new Set<string>()
  const ours = overlay(permLayers, known, kept, coveredKeys, inline.permission !== undefined)
  // Nothing to write (every key is held by an operator's deny): the value stays as it is, byte for byte.
  const keptAll = (): { env: string | undefined; report: OpencodeAskReport } => ({ env: prior, report: { ...report, keptDeny: [...kept].sort(), coveredDeny: [...coveredKeys].sort() } })
  const block = asBlock(inline.permission)
  for (const [k, v] of Object.entries(ours)) { delete block[k]; block[k] = v }
  const next: Block = { ...inline, permission: block }
  for (const [name, perm] of effectiveAgents) {
    const reached = known.filter(k => k === "*" || Object.keys(perm).some(e => concerns(e, k)))
    if (reached.length === 0) continue
    // The agent's own block is read over the config-level one, as OpenCode merges them.
    const mine = overlay([...permLayers, ...(agentLayers.get(name) ?? [])], reached, new Set(), coveredKeys)
    if (Object.keys(mine).length === 0) continue
    const agents: Block = isObject(next.agent) ? { ...next.agent } : {}
    const def: Block = isObject(agents[name]) ? { ...(agents[name] as Block) } : {}
    const agentBlock = asBlock(def.permission)
    for (const [k, v] of Object.entries(mine)) { delete agentBlock[k]; agentBlock[k] = v }
    agents[name] = { ...def, permission: agentBlock }
    next.agent = agents
    report.agents.push(name)
    report.agentLines[name] = Object.keys(mine).filter(k => mine[k] === "ask")
  }
  if (Object.keys(ours).length === 0 && report.agents.length === 0) return keptAll()
  report.written = Object.keys(ours).filter(k => ours[k] === "ask")
  report.keptDeny = [...kept].sort()
  report.coveredDeny = [...coveredKeys].sort()
  return { env: JSON.stringify(next), report }
}

/**
 * The config files opencode may read, each as strict JSON (the same list the small-model pin walks). A file that is not there is skipped; one that is
 * there and is not a JSON object (comments, trailing commas) is `unreadable`: the lines are then not written, and that is reported. No home-made parser.
 */
export function readOpencodeConfigs(
  decl: NonNullable<AgentCliSmallModel["userConfig"]> | undefined,
  cwd: string,
  env: Record<string, string | undefined>,
): OpencodeConfigRead[] {
  if (decl === undefined) return []
  const out: OpencodeConfigRead[] = []
  const globals = new Set(globalConfigFiles(decl, env))
  for (const file of new Set(userConfigFiles(decl, cwd, env))) {
    let text: string
    try {
      if (!existsSync(file)) continue
      text = readFileSync(file, "utf8")
    } catch {
      out.push({ file, unreadable: true })
      continue
    }
    if (text.trim() === "") continue
    try {
      const parsed: unknown = JSON.parse(text)
      out.push(isObject(parsed) ? { file, value: parsed, ...(globals.has(file) ? { global: true as const } : {}) } : { file, unreadable: true })
    } catch {
      out.push({ file, unreadable: true })
    }
  }
  return out
}
