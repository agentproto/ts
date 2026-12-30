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
 * `read-only` denies everything (`*`) and then allows only `read`, `glob`,
 * `grep` and `list`. That also closes `execute` (opencode's code-mode tool,
 * which calls MCP servers' tools) and `subagent`; an MCP tool is never known to
 * be read-only, so a read-only session gets none.
 *
 * Known limit (documented, not silent): a user's per-agent
 * `agent.<name>.permission` block is merged after the config-level one and can
 * still re-introduce a prompt or an allowance.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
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
export type OpencodePermissionBlock = Readonly<
  Record<string, OpencodePermissionAction | Readonly<Record<string, OpencodePermissionAction>>>
>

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
  // Deny by default, then name what a read-only session may do. A list of the
  // mutating tools to refuse is not enough: opencode 2.6.7 also reaches an MCP
  // server's tools (which can write) through its `execute` tool, and a tool it
  // adds later would be allowed. `edit`/`bash` stay named so the ask lines'
  // "a deny holds the whole family" rule still sees them. The `read` patterns
  // are opencode's own defaults for secrets files.
  "read-only": {
    "*": "deny",
    read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
    glob: "allow",
    grep: "allow",
    list: "allow",
    edit: "deny",
    bash: "deny",
  },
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

/**
 * The built-in agents of the pinned OpenCode, as measured on 2.7.0 (`opencode debug agents`, a clean config), in the config form. `opencode debug agents` is NOT
 * run at session start: it starts a background `serve --service` that outlives it and keeps the config of the FIRST launch, and what it prints already holds
 * the operator's layers. So the list is a table, good for the version measured only: any other version, or none pinned, and no line is written.
 *
 * Each agent's rule list is: the defaults (`OPENCODE_DEFAULTS`), the agent's own block (this table), then the config's general `permission`, then the agent's
 * `agent.<name>.permission`, and last two `browser` denies that no config can reach. So a general line of ours comes AFTER an agent's built-in refusal and
 * softens it (measured: with `edit: ask` a build session's explore sub-agent got its `edit` through the handler and the file changed), while an agent's own
 * block in the config comes after ours and holds.
 */
export const OPENCODE_BUILTIN_VERSION = "2.7.0"
const OPENCODE_DEFAULTS: Block = { "*": "allow", read: { "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" } }
const builtinAgents = (planDir: string): Readonly<Record<string, Block>> => ({
  build: { question: "allow" },
  compaction: {},
  explore: {
    "*": "deny", shell: "allow", grep: "allow", glob: "allow", webfetch: "allow", websearch: "allow",
    read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" }, execute: "allow", subagent: "deny", external_directory: "allow",
  },
  general: { question: "deny" },
  plan: { question: "allow", edit: { "*": "deny", [planDir]: "allow" }, opencode_api: "deny" },
  summary: { "*": "deny" },
  title: { "*": "deny" },
})

/** The built-in agents for this spawn, or why they are not known. */
export type OpencodeBuiltinAgents = { agents: Readonly<Record<string, Block>> } | { unknown: "version" | "home" | "platform"; version?: string }

/**
 * The table for the OpenCode this spawn runs: the version comes from the pinned package in the arguments (`@opencode/cli@x.y.z`), the plan directory from
 * the session's own HOME as OpenCode joins it (measured: `HOME/.opencode/plan/*`, a trailing slash and `..` normalised, a symlink kept, HOME unset means the
 * account's home). A different version, none pinned, a HOME that is not an absolute path, or Windows (not measured): unknown.
 */
export function opencodeBuiltinAgents(binArgs: readonly string[], env: Record<string, string | undefined>, platform: string = process.platform): OpencodeBuiltinAgents {
  const version = binArgs.map(a => /^@opencode\/cli@(\d+\.\d+\.\d+)$/.exec(a)?.[1]).find(v => v !== undefined)
  if (version === undefined) return { unknown: "version" }
  if (version !== OPENCODE_BUILTIN_VERSION) return { unknown: "version", version }
  if (platform === "win32") return { unknown: "platform" }
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir()
  if (!isAbsolute(home)) return { unknown: "home" }
  return { agents: builtinAgents(join(home, ".opencode", "plan", "*")) }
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
/** The tools OpenCode answers as one permission (`shell`/`bash`, `write`/`edit`/`apply_patch`): the same table the written lines are read with. */
export const opencodePermissionFamily = familyOf

/** What `withOpencodeAskLines` did, for the session's fiche: which lines went in, which a `deny` of the operator kept out, and what it could not do. */
export interface OpencodeAskReport {
  /** Keys written as `ask` in the session's inline config. */
  written: string[]
  /** The keys written in each agent's own `permission` block (an agent whose block would answer after ours): a line may be written there and nowhere else. */
  agentLines: Record<string, string[]>
  /** Keys whose line is not written because a layer of the config denies them, though the layers read together do not (a nearer layer allows them): the tool is NOT refused, and our question is not asked. */
  coveredDeny: string[]
  /**
   * Written keys whose question is born only from our line: before it, no layer (files, inline, any agent block) held an `ask` or a pattern for the
   * key's family or for `*`, so the harness would not have asked. Never `read` (OpenCode asks for a `.env` by default), never `*`, and none at all
   * when `*` was written. A key not listed here may have been asked before our line: its questions stay held.
   */
  releasable: string[]
  /** Why `releasable` is empty although lines were written, when it is for a reason beyond the config: a markdown agent file is present, and its own questions are not read. */
  releaseHeldBy?: "markdown-agents"
  /** Keys the operator's own `deny` keeps: the line is not written, the `deny` stays. */
  keptDeny: string[]
  /** Keys that are not verified names: not written. */
  unknownKeys: string[]
  /** Agents whose own `permission` block got our lines (they are merged after the config-level block). */
  agents: string[]
  /** The keys put back in an agent's own block because the agent refused them (a built-in refusal, or one the operator wrote) before our general line, and our line would have asked them. */
  restoredDeny: Record<string, string[]>
  /** Agents that exist but whose block was not written: a markdown file defines or overrides them, and a block of ours could change what that file says. */
  agentsNotWritten: string[]
  /** Why nothing was written, when that is so: a config file that is not strict JSON (comments?) hides a possible `deny`; the inline value is not a JSON object. */
  limit?: { kind: "config-unreadable"; files: string[] } | { kind: "inline-not-json" } | { kind: "config-order-unknown"; files: string[] } | { kind: "builtin-agent-overridden"; agents: string[]; files: string[] } | { kind: "builtin-agents-unknown"; reason: "version" | "home" | "platform"; version?: string }
}

type Block = Record<string, unknown>
const isObject = (v: unknown): v is Block => typeof v === "object" && v !== null && !Array.isArray(v)
const asBlock = (v: unknown): Block => (typeof v === "string" ? { "*": v } : isObject(v) ? { ...v } : {})
/** An allow is asked where our lines ask the key: nothing is allowed behind our question. A deny stays, whatever it is nested in. */
const asAsked = (v: unknown): unknown => (v === "allow" ? "ask" : isObject(v) ? Object.fromEntries(Object.entries(v).map(([p, a]) => [p, a === "allow" ? "ask" : a])) : v)
/**
 * The ONE place a value we write passes through: for a key our lines ask (the key itself, one it meets, or `*`, which covers every key), an `allow` is asked,
 * at any depth of the value, so no `allow` of a key we ask is written in the general block, in an agent's block, by `overlay` or by `restore`. A deny stays.
 */
const forAsked = (asked: readonly string[], key: string, v: unknown): unknown => (key === "*" ? asked.length > 0 : asked.includes("*") || asked.some(a => meets(a, key))) ? asAsked(v) : v
const isDeny = (v: unknown): boolean => v === "deny" || (isObject(v) && Object.values(v).includes("deny"))

/** What each of the config files holds, read as strict JSON. A file that exists and is not a JSON object is `unreadable` (JSONC with comments, for one). */
export type OpencodeConfigRead = { file: string; value: Block; global?: true } | { file: string; unreadable: true } | { file: string; markdownAgent: string }

/**
 * A permission key is read as a glob (measured on 2.6.7: `sh*`, `?hell` and `*ell` deny `shell`, `ba*` does not: the match is on the tool's own
 * permission name, `shell`, and `bash` is only its alias; `[s]hell` is no pattern). `*` and `?` are the only wildcards.
 */
const isGlob = (k: string): boolean => /[*?]/.test(k)
const globRe = (k: string): RegExp => new RegExp(`^${k.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`)
/** The names a glob key is tried against for this tool: the canonical name of the permission (every member for the write family, whose canonical name was not measured). */
const globTargets = (tool: string): readonly string[] => (tool === "shell" || tool === "bash" ? ["shell"] : familyOf(tool))

/**
 * Two keys may speak about the same tool (the ONE matching function: a key against a tool, a file's key against another file's, a glob against an alias).
 * They meet when they name the same family (`shell`/`bash`, `write`/`edit`/`apply_patch`), or when one is a glob that matches a name of the other's
 * family (`sh*` meets `bash`: it matches `shell`), or when both are globs (`*` included): two globs are taken to overlap, the cautious reading.
 */
function meets(a: string, b: string): boolean {
  if (isGlob(a) && isGlob(b)) return true
  if (isGlob(a)) return globTargets(b).some(n => globRe(a).test(n))
  if (isGlob(b)) return globTargets(a).some(n => globRe(b).test(n))
  return familyOf(a).includes(b)
}

/**
 * The entry `entryKey` answers for the probed `key`. A tool name: they `meets`. The probe `*` (every tool, not a tool) is answered by the entries named `*`
 * only. A glob key that is itself the probe (a glob an operator wrote, looked at by its own text) is answered by `*`, by the same key, and by a glob that
 * matches its text.
 */
function speaksAbout(entryKey: string, key: string): boolean {
  if (key === "*") return entryKey === "*"
  if (isGlob(key)) return entryKey === "*" || entryKey === key || (isGlob(entryKey) && globRe(entryKey).test(key))
  return meets(entryKey, key)
}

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
      if (!speaksAbout(k, key)) continue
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
      const after = globs.some(g => meets(g, k))
      if (!refused && !after) continue
      out[k] = forAsked(keys, k, effective(layers, k))
      if (refused && !covered(layers, k, strongest)) keptDeny.add(k)
      else coveredKeys.add(k)
      if (refused && isGlob(k)) globs.push(k)
    }
  }
  return out
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * What an agent must say after our general lines so that what it refused before them is still refused (`before`: the agent's rule list without our lines;
 * `after`: with them). Each key the lists name, and each key we ask, is read both ways by the one `effective`: a key that had a deny and answers differently
 * now is written back with the value it had. When the agent's `*` was a deny (explore, summary, title) and no longer is, `*` comes back first and EVERY key
 * comes back after it, as it was (an allow as a question, where our lines ask the key): a bare `*: deny` after them would refuse what the operator allowed.
 */
function restore(before: readonly Block[], after: readonly Block[], asked: readonly string[]): Block {
  // The keys in OpenCode's order: a key a later block sets again goes last. Ours (`asked`) are in the general block, after the agent's built-in ones.
  const names: string[] = []
  for (const k of [...before.flatMap(b => Object.keys(b)), ...asked]) {
    if (k === "*") continue
    const i = names.indexOf(k)
    if (i >= 0) names.splice(i, 1)
    names.push(k)
  }
  const out: Block = {}
  const starBefore = effective(before, "*")
  const starAfter = effective(after, "*")
  const replay = isDeny(starBefore) && !sameValue(starBefore, starAfter)
  if (replay) out["*"] = forAsked(asked, "*", starBefore)
  for (const name of names) {
    const was = effective(before, name)
    if (was === undefined) continue
    const target = forAsked(asked, name, was)
    // Only what the agent would not answer as before: what `*` and the keys written so far already give is not written again.
    const got = effective([...after, out], name)
    if (replay ? !sameValue(got, target) : isDeny(was) && !sameValue(got, target)) out[name] = target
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
  builtin: OpencodeBuiltinAgents,
): { env: string | undefined; report: OpencodeAskReport } {
  const report: OpencodeAskReport = { written: [], releasable: [], agentLines: {}, coveredDeny: [], keptDeny: [], unknownKeys: [], agents: [], restoredDeny: {}, agentsNotWritten: [] }
  if (keys.length === 0) return { env: prior, report }
  const known = keys.filter(k => ASK_KEYS.has(k))
  report.unknownKeys = keys.filter(k => !ASK_KEYS.has(k))
  if (known.length === 0) return { env: prior, report }
  const unreadable = files.flatMap(f => ("unreadable" in f ? [f.file] : []))
  if (unreadable.length > 0) return { env: prior, report: { ...report, limit: { kind: "config-unreadable", files: unreadable } } }
  // Without the list of the agents' own refusals a general line would soften what an agent refuses, and it applies to every agent: no line is written.
  if ("unknown" in builtin) return { env: prior, report: { ...report, limit: { kind: "builtin-agents-unknown", reason: builtin.unknown, ...(builtin.version !== undefined ? { version: builtin.version } : {}) } } }
  const table = builtin.agents
  // The global config files are layered by OpenCode in an order that could not be established (two of them disagreed with themselves when measured, each
  // way round): when two of them speak about a key we write (their permission block or an agent's, a glob key included; with a `*` line, any key
  // that two of them both speak about), no line is written and the limit says so.
  const globalKeys = (f: OpencodeConfigRead): string[] => {
    if (!("value" in f) || f.global !== true) return []
    // `asBlock`: a simple value (`"permission": "deny"`) is the block `{ "*": "deny" }`, in the config level and in an agent's block alike.
    const out: string[] = f.value.permission !== undefined ? Object.keys(asBlock(f.value.permission)) : []
    if (isObject(f.value.agent)) for (const def of Object.values(f.value.agent)) if (isObject(def) && def.permission !== undefined) out.push(...Object.keys(asBlock(def.permission)))
    return out
  }
  const globalFiles = files.filter(f => globalKeys(f).length > 0)
  const speaks = (keys: readonly string[]): boolean => keys.some(e => known.some(k => (k === "*" ? false : meets(e, k))))
  const carriers = known.every(k => k === "*")
    ? globalFiles.filter((f, i) => globalFiles.some((g, j) => j !== i && globalKeys(f).some(a => globalKeys(g).some(b => meets(a, b)))))
    : globalFiles.filter(f => speaks(globalKeys(f)) || (known.includes("*") && globalFiles.some(g => g !== f && globalKeys(f).some(a => globalKeys(g).some(b => meets(a, b))))))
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
  // Whether an agent is disabled: the last layer that says so decides. A block of ours for a disabled agent would bring it back (measured), so none is written.
  const disabled = new Map<string, boolean>()
  for (const layer of layers) {
    if (layer.permission !== undefined) { const b = asBlock(layer.permission); permLayers.push(b) }
    if (isObject(layer.agent)) {
      for (const [name, def] of Object.entries(layer.agent)) {
        if (isObject(def) && typeof def.disable === "boolean") disabled.set(name, def.disable)
        if (isObject(def) && def.permission !== undefined) {
          const b = asBlock(def.permission)
          effectiveAgents.set(name, { ...(effectiveAgents.get(name) ?? {}), ...b })
          agentLayers.set(name, [...(agentLayers.get(name) ?? []), b])
        }
      }
    }
  }
  const markdownFiles = new Map<string, string[]>()
  for (const f of files) if ("markdownAgent" in f) markdownFiles.set(f.markdownAgent, [...(markdownFiles.get(f.markdownAgent) ?? []), f.file])
  const markdownAgents = new Set(markdownFiles.keys())
  const kept = new Set<string>()
  const coveredKeys = new Set<string>()
  const ours = overlay(permLayers, known, kept, coveredKeys, inline.permission !== undefined)
  // Nothing to write (every key is held by an operator's deny): the value stays as it is, byte for byte.
  const keptAll = (): { env: string | undefined; report: OpencodeAskReport } => ({ env: prior, report: { ...report, keptDeny: [...kept].sort(), coveredDeny: [...coveredKeys].sort() } })
  const block = asBlock(inline.permission)
  for (const [k, v] of Object.entries(ours)) { delete block[k]; block[k] = v }
  const next: Block = { ...inline, permission: block }
  // The general layers once our lines are in the inline value (the inline `permission` is the last of them).
  const permLayersWithOurs = inline.permission !== undefined ? [...permLayers.slice(0, -1), block] : [...permLayers, block]
  const asked = Object.keys(ours).filter(k => ours[k] === "ask")
  // Every agent that exists: the built-in ones of the table and the ones the operator defines, minus the disabled ones and the ones a markdown file defines.
  const overridden: string[] = []
  for (const name of new Set([...effectiveAgents.keys(), ...Object.keys(table)])) {
    if (disabled.get(name) === true) continue
    const perm = effectiveAgents.get(name) ?? {}
    const own = agentLayers.get(name) ?? []
    const base: Block[] = table[name] !== undefined ? [OPENCODE_DEFAULTS, table[name]!] : [OPENCODE_DEFAULTS]
    const reached = Object.keys(perm).length === 0 ? [] : known.filter(k => k === "*" || Object.keys(perm).some(e => meets(e, k)))
    // The agent's own block is read over the config-level one, as OpenCode merges them: an allow there would answer after ours.
    const mine = reached.length === 0 ? {} : overlay([...permLayers, ...own], reached, new Set(), coveredKeys)
    // A refusal the agent had before our general line (its built-in one, or a layer's) comes back after it, with the value it had.
    const restored = restore([...base, ...permLayers, ...own], [...base, ...permLayersWithOurs, ...own, mine], asked)
    // A markdown file that carries the name of an agent: its own block is not ours to write. If that agent has a refusal to put back, a general line would
    // soften it and nothing can restore it: no line at all, and the limit names the file.
    if (markdownAgents.has(name)) {
      if (table[name] !== undefined && Object.keys(restored).length > 0) overridden.push(name)
      else report.agentsNotWritten.push(name)
      continue
    }
    const lines: Block = { ...mine }
    for (const [k, v] of Object.entries(restored)) { delete lines[k]; lines[k] = v }
    if (Object.keys(lines).length === 0) continue
    const agents: Block = isObject(next.agent) ? { ...next.agent } : {}
    const def: Block = isObject(agents[name]) ? { ...(agents[name] as Block) } : {}
    const agentBlock = asBlock(def.permission)
    for (const [k, v] of Object.entries(lines)) { delete agentBlock[k]; agentBlock[k] = v }
    agents[name] = { ...def, permission: agentBlock }
    next.agent = agents
    report.agents.push(name)
    report.agentLines[name] = Object.keys(mine).filter(k => mine[k] === "ask" && restored[k] === undefined)
    const back = Object.keys(restored).filter(k => isDeny(restored[k]))
    if (back.length > 0) report.restoredDeny[name] = back
  }
  // An agent known only by its markdown file is reported too.
  for (const n of markdownAgents) if (!report.agentsNotWritten.includes(n) && !overridden.includes(n)) report.agentsNotWritten.push(n)
  if (overridden.length > 0) return { env: prior, report: { ...report, agents: [], agentLines: {}, restoredDeny: {}, agentsNotWritten: [], limit: { kind: "builtin-agent-overridden", agents: overridden, files: overridden.flatMap(n => markdownFiles.get(n) ?? []) } } }
  if (Object.keys(ours).length === 0 && report.agents.length === 0) return keptAll()
  report.written = Object.keys(ours).filter(k => ours[k] === "ask")
  // What each written key was before our line, read as OpenCode reads it (`effective`, one layer alone and all of them together, the config level and each
  // agent's own block over it): only an absent value or a plain `allow` lets the question be released; an `ask`, a pattern or any doubt keeps it held.
  // A built-in agent's own refusals come before every layer and ask nothing: over them a value counts as quiet when no `ask` is left in it (a `deny` with the
  // plan folder's `allow` exception is quiet: the question on that folder is born of our line, as is any `allow` of the agent that we now ask).
  const plain = (v: unknown): boolean => v === undefined || v === "allow"
  const noAsk = (v: unknown): boolean => v !== "ask" && !(isObject(v) && Object.values(v).includes("ask"))
  const quiet = (blocks: readonly Block[], key: string, base: readonly Block[] = []): boolean =>
    blocks.every(l => plain(effective([l], key))) && (base.length === 0 ? plain(effective(blocks, key)) : noAsk(effective([...base, ...blocks], key)))
  const scopes: Array<{ blocks: Block[]; base: Block[] }> = [{ blocks: permLayers, base: [] }]
  for (const name of new Set([...agentLayers.keys(), ...Object.keys(table)])) {
    if (disabled.get(name) === true) continue
    scopes.push({ blocks: [...permLayers, ...(agentLayers.get(name) ?? [])], base: table[name] !== undefined ? [OPENCODE_DEFAULTS, table[name]!] : [] })
  }
  // A markdown agent may carry a question of its own (`permission: shell: ask`), and its header is not read: with one present, nothing is released.
  if (markdownAgents.size > 0) report.releaseHeldBy = "markdown-agents"
  report.releasable = report.written.includes("*") || markdownAgents.size > 0 ? [] : report.written.filter(k => k !== "read" && scopes.every(sc => quiet(sc.blocks, k, sc.base)))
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
  mayRead: (path: string) => boolean = () => true,
): OpencodeConfigRead[] {
  if (decl === undefined) return []
  const out: OpencodeConfigRead[] = []
  const globals = new Set(globalConfigFiles(decl, env))
  const files = [...new Set(userConfigFiles(decl, cwd, env))]
  // An agent defined (or overridden) by a markdown file next to a config file: `<dir>/agent/<name>.md` or `<dir>/agents/<name>.md`.
  for (const dir of new Set(files.map(f => dirname(f)))) {
    for (const sub of ["agent", "agents"]) {
      let entries: string[] = []
      try { if (mayRead(join(dir, sub))) entries = readdirSync(join(dir, sub)) } catch { continue }
      for (const e of entries) if (e.endsWith(".md")) out.push({ file: join(dir, sub, e), markdownAgent: e.slice(0, -3) })
    }
  }
  for (const file of files) {
    let text: string
    try {
      if (!existsSync(file) || !mayRead(file)) continue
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
