/**
 * Compile a declarative AIP-15 `WorkflowHandle` into a runnable
 * {@link RuntimeWorkflow} for {@link runWorkflow}. This is the bridge that makes
 * an authored WORKFLOW.md actually execute.
 *
 * AIP-15 leaves the IO seam (`step.inputs`, `map.over`, `loop.while`) to a
 * meta-validator. This compiler pins a concrete, minimal **reference grammar**
 * for it — the convention a manifest author writes:
 *
 *   - data refs:   `$input` · `$input.a.b` · `$steps.<id>` · `$steps.<id>.a`
 *                  · `$item` · `$item.a` · `$index`   (`$$` escapes a literal `$`)
 *   - prompts:     the above refs PLUS mustache-style `{{name}}` /
 *                  `{{a.b}}` interpolation, `{{#name}}…{{/name}}` conditional
 *                  and `{{^name}}…{{/name}}` inverted sections (see
 *                  {@link interpolateTemplate})
 *   - `step.inputs`: a JSON object whose leaf strings may be refs (resolved
 *                    recursively); non-`$` strings are literals
 *   - `map.over`:    a ref to an array
 *   - `loop.while` / approval prompt: `<ref> <op> <literal>` (`== != < <= > >=`)
 *                    or a bare ref (truthiness)
 *
 * Scope: the **linear / structured subset** of AIP-15 — steps run in document
 * order; `map`/`loop`/`parallel` nest their child step lists. Non-linear `next`
 * gotos are rejected with a clear diagnostic. `kind:"branch"` compiles in its
 * **forward-only** form: every `branches[].next`/`default`/`join` must name a
 * later sibling in the SAME step list (not backward, not into a nested map/
 * loop/parallel body). Arms are EXCLUSIVE by default — exactly one arm body
 * runs, then execution continues at the join (see `compileExclusiveBranch`);
 * `fallthrough: true` opts into the legacy "target + everything after it"
 * semantics (see `compileBranchChain`). An approval's `on_approve` /
 * `on_reject` / `on_timeout` targets follow the same forward-only, exclusive
 * rules (see `compileApproval`). Compiling a full goto graph
 * (backward jumps, cross-scope targets) is a separable follow-up; hand-author
 * a `loop` step for retry-style control flow instead.
 */

import type { Step, WorkflowHandle } from "@agentproto/workflow"
import { assertKnownStepRefs } from "@agentproto/workflow"
import type { DriverHandle } from "@agentproto/driver"
import type { ToolHandle } from "@agentproto/tool"
import type { AgentHarness, AgentRefResolution, AgentStep, AgentStepRetry, ApprovalCardArg, ApprovalCardInput, ArtifactStep, Bindings, GateStep, OutputSchemaLike, RunStep, RuntimeWorkflow, Selector, TransformStep } from "./types.js"
import { buildAgentStep, type AgentStepFields } from "./build-agent-step.js"
import { resolveRefString } from "./ref-string.js"
import { isCompilableJsonSchema, validateAgainstJsonSchema } from "./validate-input.js"

export interface CompileWorkflowOptions {
  /** TOOL contracts by id — each `tool` step resolves its handle here. */
  tools: ReadonlyMap<string, ToolHandle> | Record<string, ToolHandle>
  /** DRIVER candidates the resolver dispatches over for every tool step. */
  candidates: readonly DriverHandle[]
  /** Resolve a tool step's injected context (live capabilities) from bindings. */
  contextFor?: (toolId: string, bindings: Bindings) => unknown
  /** Sub-workflows by id, for `subworkflow` steps. */
  workflows?:
    | ReadonlyMap<string, WorkflowHandle>
    | Record<string, WorkflowHandle>
  /** App-scoped agent ids for a declarative `kind:"agent"` step's
   *  `agent.ref` — e.g. `{ "@app/reviewer": { adapter: "mastra-agent",
   *  options: { agent: "<dir>/.agentproto/agents/reviewer/AGENT.md" } } }`.
   *  Built by the host from its own app-install state (see
   *  `@agentproto/runtime`'s `resolveAgentRefsForWorkflow`). A step using
   *  `agent.ref` with this unset, or naming a ref this map doesn't have,
   *  fails compilation — never the runtime. */
  agentRefs?: ReadonlyMap<string, AgentRefResolution> | Record<string, AgentRefResolution>
  /** Non-secret host environment stamped on EVERY compiled `tool` step
   *  (its `hostEnv`, delivered to the driver through `runTool` - e.g. the
   *  owning installed app's resolved data dir as `AGENTPROTO_APP_DATA_DIR`,
   *  AIP-53 data plan) AND on every compiled `gate` step (merged over the
   *  inherited env of its subprocess). Omitted or empty ⇒ steps compile
   *  without a `hostEnv`, exactly as before. */
  hostEnv?: Record<string, string>
  /** Where a non-fatal remark about the workflow goes (one line each), e.g. a declared approval card that names no approval step.
   *  Omitted: nothing is said. A remark never fails the compile. */
  onWarn?: (line: string) => void
  /** Whether a tool is registered right now; asked as an `optional` tool step starts. Omitted: an `optional` step always dispatches. */
  isToolRegistered?: (toolId: string) => Promise<boolean>
}

export class WorkflowCompileError extends Error {
  constructor(message: string) {
    super(`compileWorkflow: ${message}`)
    this.name = "WorkflowCompileError"
  }
}

// ── reference + predicate resolution (the AIP-16 IO seam) ────────────

const get = <T>(
  m: ReadonlyMap<string, T> | Record<string, T>,
  key: string,
): T | undefined =>
  m instanceof Map ? m.get(key) : (m as Record<string, T>)[key]

function dig(value: unknown, path: readonly string[]): unknown {
  let v = value
  for (const seg of path) {
    if (v == null) return undefined
    v = (v as Record<string, unknown>)[seg]
  }
  return v
}

const REF_RE = /^\$(input|item|steps|run)((?:\.[^.]+)*)$/

/**
 * The prefix form of the ref grammar: a ref token at the START of a string
 * that continues with a literal suffix (e.g. `$input.bookDir/knowledge` —
 * resolve `$input.bookDir`, append `/knowledge` verbatim). The token's path
 * segments stop at the first `.`, `$`, or `/` — so `$input.a$b/c` resolves
 * `$input.a` with rest `$b/c`. `$index` is recognized as a whole token too.
 */
const REF_PREFIX_RE = /^\$(?:input|item|steps|run|index)((?:\.[^.$/]+)*)/

/** Resolve a single `$…` reference string against the run bindings. */
export function resolveRef(ref: string, b: Bindings): unknown {
  if (ref === "$index") return b.index
  const m = ref.match(REF_RE)
  if (!m) throw new WorkflowCompileError(`bad reference '${ref}'`)
  const segs = m[2] ? m[2].slice(1).split(".") : []
  switch (m[1]) {
    case "input":
      return dig(b.input, segs)
    case "item":
      return dig(b.item, segs)
    case "steps": {
      const [stepId, ...rest] = segs
      if (!stepId) throw new WorkflowCompileError(`'$steps' needs a step id`)
      return dig(b.steps[stepId], rest)
    }
    // AIP-58 §4 — `$run.workspace`, a convenience alias for the run
    // workspace path (see `Bindings.run`).
    case "run":
      return dig(b.run, segs)
  }
}

/** Resolve the leading ref token of a string (see {@link REF_PREFIX_RE}):
 *  if `value` starts with a `$input`/`$item`/`$steps`/`$index` reference
 *  token, resolve it against the bindings and return the resolved value plus
 *  the literal remainder (`rest`). Throws exactly like {@link resolveRef} for
 *  a matched-but-malformed token; returns `undefined` when the string does
 *  not START with a ref token at all (caller decides pass-through vs error). */
export function resolveRefPrefixed(
  value: string,
  b: Bindings,
): { resolved: unknown; rest: string } | undefined {
  const m = value.match(REF_PREFIX_RE)
  if (!m) return undefined
  const token = value.slice(0, m[0].length)
  return { resolved: resolveRef(token, b), rest: value.slice(m[0].length) }
}

// ── mustache-style prompt interpolation ──────────────────────────────

/** A `{{…}}` tag name: dotted identifier path (`url`, `a.b.c`). */
const TAG_NAME = "(?:[\\w$-]+)(?:\\.(?:[\\w$-]+))*"
const TAG_RE = new RegExp(`\\{\\{(${TAG_NAME})\\}\\}`, "g")
const SECTION_OPEN_RE = new RegExp(`\\{\\{([#^])(${TAG_NAME})\\}\\}`, "g")
const TAG_TOKEN_RE = new RegExp(`\\{\\{([#^/])(${TAG_NAME})\\}\\}`, "g")

interface SectionMatch {
  kind: string
  name: string
  inner: string
  start: number
  end: number
}

/** Leftmost `{{#name}}…{{/name}}` (conditional) or `{{^name}}…{{/name}}`
 *  (inverted). Same-name sections nest: the close is the one that balances
 *  the open; when the template is not balanced it falls back to the first
 *  close. An open that is never closed is left as text. */
function findSection(text: string): SectionMatch | undefined {
  SECTION_OPEN_RE.lastIndex = 0
  for (let o = SECTION_OPEN_RE.exec(text); o; o = SECTION_OPEN_RE.exec(text)) {
    const name = o[2]!
    const from = o.index + o[0].length
    let depth = 1
    let first = -1
    let balanced = -1
    TAG_TOKEN_RE.lastIndex = from
    for (let t = TAG_TOKEN_RE.exec(text); t; t = TAG_TOKEN_RE.exec(text)) {
      if (t[2] !== name) continue
      if (t[1] !== "/") {
        depth++
        continue
      }
      if (first === -1) first = t.index
      if (--depth === 0) {
        balanced = t.index
        break
      }
    }
    if (first === -1) continue
    const close = balanced === -1 ? first : balanced
    return {
      kind: o[1]!,
      name,
      inner: text.slice(from, close),
      start: o.index,
      end: close + name.length + 5,
    }
  }
  return undefined
}

/** Resolve a `{{…}}` tag name against the bindings — the same paths the
 *  `$…` ref grammar reaches: `input.x`, `item.x`, `steps.<id>.x`, `index`,
 *  and a bare name as shorthand for a top-level workflow input. */
function resolveTagName(name: string, b: Bindings): unknown {
  const segs = name.split(".")
  const head = segs[0]!
  if (head === "input") return segs.length === 1 ? b.input : dig(b.input, segs.slice(1))
  if (head === "item") return segs.length === 1 ? b.item : dig(b.item, segs.slice(1))
  if (head === "steps" && segs.length > 1)
    return dig(b.steps[segs[1]!], segs.slice(2))
  if (head === "index" && segs.length === 1) return b.index
  if (head === "run") return segs.length === 1 ? b.run : dig(b.run, segs.slice(1))
  return dig(b.input, segs)
}

/** Stringify an interpolated value: strings verbatim, objects/arrays as
 *  JSON, everything else (numbers, booleans) via `String()`, null as "" —
 *  mustache convention. */
function stringifyValue(v: unknown): string {
  if (v === null) return ""
  if (typeof v === "string") return v
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

/**
 * Interpolate mustache-style `{{…}}` templates against the run bindings.
 *
 *   - `{{name}}` / `{{a.b}}` → the resolved value stringified; a MISSING
 *     value leaves the placeholder as-is (never crashes, never renders
 *     "undefined" into an agent prompt).
 *   - `{{#name}}…{{/name}}` renders the inner text only when `name` is
 *     truthy; `{{^name}}…{{/name}}` only when falsy. When a section tag
 *     sits alone on its line (only whitespace around it), the whole line
 *     collapses too — so a dropped section doesn't leave blank lines behind.
 *   - Sections nest: inner text is interpolated recursively.
 */
export function interpolateTemplate(template: string, b: Bindings): string {
  // Single pass: `done` holds what has been consumed so far. Author-written
  // text is `raw` (its tags are replaced at the end); anything produced from a
  // value or a rendered section is `lit` and is emitted verbatim, never
  // scanned again for sections or tags.
  const done: Array<{ lit: boolean; s: string }> = []
  const joined = () => done.map((x) => x.s).join("")
  const cut = (n: number) => {
    let left = n
    for (let i = 0; i < done.length; i++) {
      const seg = done[i]!
      if (left >= seg.s.length) {
        left -= seg.s.length
        continue
      }
      seg.s = seg.s.slice(0, left)
      done.length = i + 1
      return
    }
  }
  let rest = template
  for (;;) {
    const m = findSection(rest)
    if (!m) break
    const { kind, name, inner } = m
    const value = resolveTagName(name, b)
    const truthy = kind === "#" ? Boolean(value) : !value
    const { start, end } = m
    done.push({ lit: false, s: rest.slice(0, start) })
    const before = joined()
    const after = rest.slice(end)
    // Standalone-line detection: only whitespace between the tag and the
    // enclosing newlines on both sides.
    const lineStart = before.lastIndexOf("\n") + 1
    const nl = after.indexOf("\n")
    const standalone =
      before.slice(lineStart).trim() === "" &&
      (nl === -1 ? after : after.slice(0, nl)).trim() === ""
    let replacement: string
    if (!truthy) {
      replacement = ""
    } else {
      replacement = interpolateTemplate(inner, b)
      if (standalone) {
        // The newline that terminated the open-tag line and the whitespace +
        // newline that began the close-tag line belong to the tags, not the
        // rendered body.
        replacement = replacement.replace(/^\n/, "").replace(/\n[ \t]*$/, "")
      }
    }
    // Only a standalone section swallows its own line's leading whitespace;
    // an inline one keeps everything before it on the line.
    if (standalone) cut(lineStart)
    done.push({ lit: true, s: replacement })
    rest = standalone
      ? truthy
        ? nl === -1
          ? after
          : after.slice(nl)
        : after.slice(nl + 1)
      : after
  }
  done.push({ lit: false, s: rest })
  return done
    .map((seg) =>
      seg.lit
        ? seg.s
        : seg.s.replace(TAG_RE, (whole, name: string) => {
            const v = resolveTagName(name, b)
            return v === undefined ? whole : stringifyValue(v)
          }),
    )
    .join("")
}

/**
 * Render an agent/approval step prompt for a run: `$…` refs first (a whole
 * string that starts with a ref token resolves exactly as before — a
 * ref-prefixed string resolves the token and interpolates the literal rest),
 * then mustache interpolation over the remainder / non-ref strings.
 */
function renderPrompt(raw: string, b: Bindings): string {
  if (raw.startsWith("$$")) return raw.slice(1)
  if (raw.startsWith("$")) {
    const pref = resolveRefPrefixed(raw, b)
    if (pref) {
      const head =
        pref.rest === "" ? String(pref.resolved) : stringifyValue(pref.resolved)
      return head + interpolateTemplate(pref.rest, b)
    }
  }
  return interpolateTemplate(raw, b)
}

/** Recursively resolve a value node: refs in strings, into arrays/objects. */
export function resolveValue(node: unknown, b: Bindings): unknown {
  if (typeof node === "string") {
    if (node.startsWith("$$")) return node.slice(1) // $$ → literal $
    if (node.startsWith("$")) return resolveRef(node, b)
    return node
  }
  if (Array.isArray(node)) return node.map((n) => resolveValue(n, b))
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>))
      out[k] = resolveValue(v, b)
    return out
  }
  return node
}

/** Like {@link resolveRef} but reports whether the referenced path actually
 *  exists in the bindings — a strict subworkflow projection uses this to turn
 *  a silently-`undefined` reference into a named error instead. */
function refPathExists(ref: string, b: Bindings): boolean {
  const m = ref.match(REF_RE)
  if (!m) return false
  const segs = m[2] ? m[2].slice(1).split(".") : []
  let v: unknown
  if (m[1] === "steps") {
    const [stepId, ...rest] = segs
    if (!stepId || !(stepId in b.steps)) return false
    v = b.steps[stepId]
    segs.length = 0
    segs.push(...rest)
  } else {
    v = m[1] === "input" ? b.input : m[1] === "run" ? b.run : b.item
  }
  for (const seg of segs) {
    if (v === null || typeof v !== "object") return false
    const o = v as Record<string, unknown>
    if (!(seg in o)) return false
    v = o[seg]
  }
  return true
}

/** Strict variant of {@link resolveValue} for a subworkflow step's input
 *  projection: an exact `$…` reference that resolves to `undefined` AND names
 *  a path that doesn't exist in the bindings is a hard error naming the step
 *  and key — never a silent `undefined` handed to the child. */
export function resolveValueStrict(node: unknown, b: Bindings, label: string): unknown {
  if (typeof node === "string") {
    if (node.startsWith("$$")) return node.slice(1) // $$ → literal $
    if (node.startsWith("$")) {
      const v = resolveRef(node, b)
      if (v === undefined && !refPathExists(node, b)) {
        throw new WorkflowCompileError(
          `${label}: reference '${node}' resolves to nothing — the referenced field does not exist`,
        )
      }
      return v
    }
    return node
  }
  if (Array.isArray(node)) return node.map((n) => resolveValueStrict(n, b, label))
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>))
      out[k] = resolveValueStrict(v, b, label)
    return out
  }
  return node
}

const COMPARATORS: Record<string, (a: number, b: number) => boolean> = {
  "<": (a, c) => a < c,
  "<=": (a, c) => a <= c,
  ">": (a, c) => a > c,
  ">=": (a, c) => a >= c,
}

function literal(token: string, b: Bindings): unknown {
  if (token.startsWith("$")) return resolveRef(token, b)
  if (token === "true") return true
  if (token === "false") return false
  if (token === "null") return null
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token)
  return token.replace(/^['"]|['"]$/g, "")
}

/** Evaluate a `while`/`when` predicate string against the bindings. */
export function evalPredicate(expr: string, b: Bindings): boolean {
  const m = expr.match(/^(.+?)\s*(==|!=|<=|>=|<|>)\s*(.+)$/)
  if (!m) return Boolean(literal(expr.trim(), b)) // bare ref → truthiness
  const left = literal(m[1]!.trim(), b)
  const right = literal(m[3]!.trim(), b)
  switch (m[2]) {
    case "==":
      return left === right
    case "!=":
      return left !== right
    default: {
      const cmp = COMPARATORS[m[2]!]!
      return cmp(Number(left), Number(right))
    }
  }
}

// ── step compilation ─────────────────────────────────────────────────

/** AIP step ids may be paths/refs; the runtime key is the last segment. */
function normalizeToolId(ref: string): string {
  let s = ref.trim()
  if (s.endsWith("/TOOL.md")) s = s.slice(0, -"/TOOL.md".length)
  const slash = s.lastIndexOf("/")
  return slash === -1 ? s : s.slice(slash + 1)
}

/** The manifest step of kind `K`, from the AIP-15 discriminated union. */
type StepOf<K extends Step["kind"]> = Extract<Step, { kind: K }>

/** A declarative `kind:"artifact"` step. The AIP-15 union does not list it,
 *  but a manifest-shaped one with plain-string `key` / `path` compiles here. */
interface DeclarativeArtifactStep {
  kind: "artifact"
  id: string
  key?: unknown
  path?: unknown
  contentType?: string
}

/** Steps an ENTRY-based handle hands over already built as runtime steps
 *  (function-valued `prompt` / `key` / `path`, or a `transform`). They pass
 *  through the compiler unchanged. */
type BuiltRuntimeStep = TransformStep | AgentStep | ArtifactStep

/** What the compiler accepts as a step: the manifest union, a declarative
 *  artifact, or an already-built runtime step. */
type SourceStep = Step | DeclarativeArtifactStep | BuiltRuntimeStep

function isBuiltRuntimeStep(s: SourceStep): s is BuiltRuntimeStep {
  switch (s.kind) {
    case "transform":
      return true
    case "agent":
      return typeof s.prompt === "function"
    case "artifact":
      return typeof s.key === "function" || typeof s.path === "function"
    default:
      return false
  }
}

// AIP step frontmatter leaves IO fields as opaque `{}`; read them dynamically.
const f = <T>(step: object, key: string): T =>
  (step as Record<string, unknown>)[key] as T

/** Validate an optional `timeout_ms` field: the JSON schema guards
 *  WORKFLOW.md-authored manifests, but a programmatic `defineWorkflow` (or
 *  entry.mjs handle) step bypasses that schema entirely — a bad value
 *  (`timeout_ms: "five"`, `timeout_ms: 0`) must fail HERE, at compile time,
 *  not silently reach the runtime dispatcher. */
function assertStepTimeoutMs(id: string, kind: string, value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new WorkflowCompileError(
      `${kind} step '${id}' has an invalid 'timeout_ms' (${JSON.stringify(value)}) — must be a number >= 1`,
    )
  }
  return value
}

function assertLinear(steps: readonly SourceStep[]): void {
  steps.forEach((s, i) => {
    const next = "next" in s ? s.next : undefined
    const followingId = steps[i + 1]?.id
    if (next && next !== followingId) {
      throw new WorkflowCompileError(
        `step '${s.id}' has a non-linear next='${next}' — the structured-subset ` +
          `compiler only runs steps in document order. Hand-author a BranchStep ` +
          `or nest structurally.`,
      )
    }
  })
}

function collectStepIds(steps: readonly SourceStep[], ids: Set<string> = new Set()): Set<string> {
  for (const s of steps) {
    if (typeof s?.id === "string") ids.add(s.id)
    if ("steps" in s && Array.isArray(s.steps)) collectStepIds(s.steps, ids)
    if ("branches" in s && Array.isArray(s.branches)) {
      for (const br of s.branches) {
        if ("steps" in br && Array.isArray(br.steps)) collectStepIds(br.steps, ids)
      }
    }
  }
  return ids
}

/** Whether any step (at any nesting depth) reuses a session via `sessionRef`.
 *  A subworkflow's steps live in its own child, which reuses the parent's
 *  release scope — so a `subworkflow` step counts as reuse (conservative). */
function usesSessionRef(steps: readonly SourceStep[]): boolean {
  for (const s of steps) {
    if (("sessionRef" in s && s.sessionRef !== undefined) || s?.kind === "subworkflow") return true
    if ("steps" in s && Array.isArray(s.steps) && usesSessionRef(s.steps)) return true
    if ("branches" in s && Array.isArray(s.branches)) {
      for (const br of s.branches) if ("steps" in br && Array.isArray(br.steps) && usesSessionRef(br.steps)) return true
    }
  }
  return false
}

/** Per-compile context: the public options plus the full set of step ids
 *  declared anywhere in THIS workflow (recomputed fresh for each nested
 *  `subworkflow` child, which has its own id namespace). */
interface Ctx {
  opts: CompileWorkflowOptions
  knownStepIds: ReadonlySet<string>
  /** `metadata.agentproto.approvalCards` of THIS workflow (a child has its own), read by own key only. */
  cards?: Readonly<Record<string, unknown>>
}

// ── declared approval cards (metadata.agentproto.approvalCards.<step>) ─────

/** Names that are never a step or an argument name here: they would reach the prototype of a plain object. */
const FORBIDDEN_CARD_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const CARD_MAX_ARGS = 20

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const ownValue = (o: unknown, key: string): unknown => (isPlain(o) && Object.hasOwn(o, key) ? o[key] : undefined)

/** The workflow's declared cards, or undefined. Own keys only: an inherited `agentproto` is not a declaration. */
function cardsOf(handle: WorkflowHandle): Readonly<Record<string, unknown>> | undefined {
  const cards = ownValue(ownValue((handle as { metadata?: unknown }).metadata, "agentproto"), "approvalCards")
  return isPlain(cards) ? cards : undefined
}

function approvalStepIds(steps: readonly SourceStep[], ids: Set<string> = new Set()): Set<string> {
  for (const s of steps) {
    if (s?.kind === "approval" && typeof s.id === "string") ids.add(s.id)
    if ("steps" in s && Array.isArray(s.steps)) approvalStepIds(s.steps, ids)
    if ("branches" in s && Array.isArray(s.branches)) {
      for (const br of s.branches) if ("steps" in br && Array.isArray(br.steps)) approvalStepIds(br.steps, ids)
    }
  }
  return ids
}

/**
 * One value of a declared card, rendered like a step's `prompt` (`$…` refs, `{{…}}` tags). Unlike the prompt, a reference that
 * does not resolve is reported as unavailable instead of being left in the text, and nothing here ever throws.
 */
function renderCardArg(raw: unknown, b: Bindings): ApprovalCardArg {
  const gone: ApprovalCardArg = { available: false }
  if (typeof raw === "number" || typeof raw === "boolean") return { available: true, value: String(raw) }
  if (typeof raw !== "string") return gone
  try {
    if (raw.startsWith("$$")) return { available: true, value: raw.slice(1) }
    if (raw.startsWith("$")) {
      const pref = resolveRefPrefixed(raw, b)
      if (pref !== undefined && pref.resolved === undefined) return gone
    }
    for (const m of raw.matchAll(TAG_RE)) if (resolveTagName(m[1]!, b) === undefined) return gone
    // A conditional section on a reference that is not there would silently drop its text; an inverted one ({{^x}}) is the author handling absence on purpose.
    for (const m of raw.matchAll(new RegExp(`\\{\\{#(${TAG_NAME})\\}\\}`, "g"))) if (resolveTagName(m[1]!, b) === undefined) return gone
    return { available: true, value: renderPrompt(raw, b) }
  } catch {
    return gone
  }
}

/** The card selector of an approval step, or undefined when its workflow declares none for it. */
function cardSelector(ctx: Ctx, stepId: string): Selector<ApprovalCardInput> | undefined {
  if (FORBIDDEN_CARD_NAMES.has(stepId)) return undefined
  const declaration = ownValue(ctx.cards, stepId)
  if (!isPlain(declaration)) return undefined
  const declared = ownValue(declaration, "args")
  const all = isPlain(declared) ? Object.keys(declared).filter(n => !FORBIDDEN_CARD_NAMES.has(n)) : []
  const names = all.slice(0, CARD_MAX_ARGS)
  const omitted = all.length - names.length
  return b => {
    const args: Record<string, ApprovalCardArg> = Object.create(null)
    for (const n of names) args[n] = renderCardArg((declared as Record<string, unknown>)[n], b)
    return { declaration, args, ...(omitted > 0 ? { omitted } : {}) }
  }
}

export function compileWorkflow(
  handle: WorkflowHandle,
  opts: CompileWorkflowOptions,
): RuntimeWorkflow {
  const steps: readonly SourceStep[] = handle.steps
  if (handle.start && handle.start !== steps[0]?.id) {
    throw new WorkflowCompileError(
      `start='${handle.start}' is not the first step — structured-subset runs in order`,
    )
  }
  const cards = cardsOf(handle)
  const ctx: Ctx = { opts, knownStepIds: collectStepIds(steps), ...(cards !== undefined ? { cards } : {}) }
  if (cards !== undefined && opts.onWarn !== undefined) {
    // One line, once: a declaration that names a step that is not an approval step of this workflow is ignored.
    const approvals = approvalStepIds([...steps, ...(((handle as { finally?: readonly SourceStep[] }).finally) ?? [])])
    const stray = Object.keys(cards).filter(k => FORBIDDEN_CARD_NAMES.has(k) || !approvals.has(k))
    if (stray.length > 0) {
      try { opts.onWarn(`workflow ${handle.id}: approvalCards names ${stray.slice(0, 5).map(k => `'${k.slice(0, 64)}'`).join(", ")}${stray.length > 5 ? ` and ${stray.length - 5} more` : ""}, which ${stray.length === 1 ? "is not an approval step" : "are not approval steps"} of this workflow: ignored`) } catch { /* a warning never fails the compile */ }
    }
  }
  // `result` is the optional output value-expression (AIP-15): map it through
  // the same ref grammar as a step's inputs. Absent ⇒ no output selector, so
  // runWorkflow falls back to the final step's result.
  const result = (handle as { result?: unknown }).result
  const output =
    result !== undefined ? (b: Bindings) => resolveValue(result, b) : undefined
  // `finally`: entry-authored cleanup steps that always run (see
  // `RuntimeWorkflow.finally`). They may read any main step's output.
  const finallySteps = (handle as { finally?: readonly SourceStep[] }).finally
  const finallyCtx: Ctx = finallySteps?.length
    ? { opts, knownStepIds: new Set([...ctx.knownStepIds, ...collectStepIds(finallySteps)]), ...(cards !== undefined ? { cards } : {}) }
    : ctx
  // AIP-58 §4 — `outputsFiles` (AIP-16, amended with `required`) survives
  // unchanged onto the compiled RuntimeWorkflow; `checkOutputsFiles`
  // (run-workflow.ts) reads it once every top-level step has finished.
  const outputsFiles = (
    handle as { outputsFiles?: Record<string, { path: string; required?: boolean; contentType?: string }> }
  ).outputsFiles
  return {
    id: handle.id,
    description: handle.description,
    steps: compileSiblingsToSteps(steps, ctx, true),
    ...(finallySteps?.length ? { finally: compileSiblingsToSteps(finallySteps, finallyCtx) } : {}),
    ...(output ? { output } : {}),
    ...(outputsFiles ? { outputsFiles } : {}),
    ...(usesSessionRef([...steps, ...(finallySteps ?? [])]) ? {} : { reusesSessions: false }),
    ...((handle as { resumeOnRestart?: unknown }).resumeOnRestart === true ? { resumeOnRestart: true } : {}),
  }
}

/**
 * Compile a sibling step list in document order. A `kind:"branch"` step
 * owns the siblings that form its arm bodies: an exclusive branch (the
 * default — see {@link compileExclusiveBranch}) compiles to one runtime node
 * and the walk resumes at its join point; a legacy `fallthrough: true`
 * branch swallows every sibling after it (see {@link compileBranchChain}),
 * so the walk stops there. An `approval` step that says where a decision leads
 * routes to its siblings the same way (see {@link compileApproval}).
 * `topLevel` is true for the workflow's own list, the only one `$end` can end.
 */
function compileSiblingsToSteps(steps: readonly SourceStep[], ctx: Ctx, topLevel = false): RunStep[] {
  assertLinear(steps)
  const out: RunStep[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.kind === "branch") {
      if (s.fallthrough === true) {
        out.push(compileBranchChain(steps, i, s, ctx))
        return out
      }
      const { node, joinIdx } = compileExclusiveBranch(steps, i, s, ctx)
      out.push(node)
      i = joinIdx - 1
      continue
    }
    if (s.kind === "approval") {
      const { nodes, nextIdx } = compileApproval(steps, i, s, ctx, topLevel)
      out.push(...nodes)
      i = nextIdx - 1
      continue
    }
    out.push(compileStep(s, ctx))
  }
  return out
}

function compileStepList(
  steps: readonly SourceStep[],
  id: string,
  ctx: Ctx,
): RunStep {
  const compiled = compileSiblingsToSteps(steps, ctx)
  if (compiled.length === 1) return compiled[0]!
  return { kind: "group", id, steps: compiled }
}

/** Resolve a branch `next`/`default`/`join` id to its index in `steps`,
 *  which MUST be a later sibling of the branch at index `i`. */
function resolveBranchTarget(steps: readonly SourceStep[], i: number, targetId: string, label: string): number {
  const idx = steps.findIndex((s) => s.id === targetId)
  if (idx === -1 || idx <= i) {
    throw new WorkflowCompileError(
      `branch '${steps[i]!.id}' ${label} targets '${targetId}', which is not a sibling later in this ` +
        `step list — the forward-only branch compiler only supports jumping to a later sibling in the ` +
        `SAME list (not backward, and not into a nested map/loop/parallel body). Hand-author a 'loop' ` +
        `step for retry-style control flow instead.`,
    )
  }
  return idx
}

/**
 * Compile an exclusive `kind:"branch"` step (index `i` in `steps`) — the
 * default branch semantics. Every arm target (`branches[].next`, `default`)
 * MUST be a later sibling in this SAME list. Sorted by position, the targets
 * partition the siblings after the branch into arm BODIES:
 *
 *   - an arm's body is its target sibling up to (not including) the next
 *     arm's target — or, for the last arm, up to the JOIN;
 *   - the join is the explicit `join:` sibling id if declared, else the
 *     sibling right after the last arm's target (so without `join:` the
 *     last arm's body is exactly its target step);
 *   - with no `default`, a no-match runs the siblings between the branch
 *     and the first arm target (the implicit default body — empty when the
 *     first target is the very next sibling). An explicit `default` makes
 *     those siblings unreachable, which fails compilation.
 *
 * Exactly one arm body runs (first truthy `when`, else the default body);
 * the caller resumes the walk at the join, so every sibling from the join on
 * runs once, whichever arm was taken. Arms sharing a target share a body.
 */
function compileExclusiveBranch(
  steps: readonly SourceStep[],
  i: number,
  branchStep: StepOf<"branch">,
  ctx: Ctx,
  sourceId: string = branchStep.id,
): { node: RunStep; joinIdx: number } {
  const branches = branchStep.branches
  const defaultTarget = branchStep.default
  const joinTarget = branchStep.join

  const armIdx = branches.map((br, k) => resolveBranchTarget(steps, i, br.next, `branches[${k}].next`))
  const defaultIdx =
    defaultTarget !== undefined ? resolveBranchTarget(steps, i, defaultTarget, "default") : undefined
  const starts = [...new Set([...armIdx, ...(defaultIdx !== undefined ? [defaultIdx] : [])])].sort(
    (a, b) => a - b,
  )
  const lastStart = starts[starts.length - 1]!
  const joinIdx =
    joinTarget !== undefined ? resolveBranchTarget(steps, i, joinTarget, "join") : lastStart + 1
  if (joinIdx <= lastStart) {
    throw new WorkflowCompileError(
      `branch '${branchStep.id}' join '${joinTarget}' must come after every arm target — ` +
        `'${steps[lastStart]!.id}' is an arm target at or after it`,
    )
  }
  if (defaultIdx !== undefined && starts[0]! > i + 1) {
    throw new WorkflowCompileError(
      `branch '${branchStep.id}': step '${steps[i + 1]!.id}' sits between the branch and its first arm ` +
        `target and belongs to no arm — with an explicit 'default' it can never run. Move it after the ` +
        `join, or make it an arm target.`,
    )
  }

  // One compiled body per distinct start index, so arms sharing a target
  // share the exact same RunStep objects.
  const bodies = new Map<number, RunStep[]>()
  const bodyAt = (start: number): RunStep[] => {
    let body = bodies.get(start)
    if (!body) {
      const pos = starts.indexOf(start)
      const end = pos + 1 < starts.length ? starts[pos + 1]! : joinIdx
      body = compileSiblingsToSteps(steps.slice(start, end), ctx)
      bodies.set(start, body)
    }
    return body
  }

  let otherwise: RunStep[] =
    defaultIdx !== undefined
      ? bodyAt(defaultIdx)
      : compileSiblingsToSteps(steps.slice(i + 1, starts[0]), ctx)
  for (let k = branches.length - 1; k >= 0; k--) {
    const condExpr = branches[k]!.when
    otherwise = [
      {
        kind: "branch",
        id: k === 0 ? branchStep.id : `${branchStep.id}__branch${k}`,
        ...(k === 0 && sourceId === branchStep.id ? {} : { sourceId }),
        cond: (b: Bindings) => evalPredicate(condExpr, b),
        then: bodyAt(armIdx[k]!),
        ...(otherwise.length > 0 ? { otherwise } : {}),
      },
    ]
  }
  return { node: otherwise[0]!, joinIdx }
}

/** The `next` of an approval's `on_approve` / `on_reject`, if declared. */
function decisionNext(step: StepOf<"approval">, field: "on_approve" | "on_reject"): string | undefined {
  const value: unknown = step[field]
  if (value === undefined) return undefined
  if (!isPlain(value) || typeof value.next !== "string" || Object.keys(value).length !== 1) {
    throw new WorkflowCompileError(
      `approval step '${step.id}' has an invalid '${field}' (${JSON.stringify(value)}): ` +
        `it takes only { next: <id of a later step> } or { next: "$end" }`,
    )
  }
  return value.next
}

/**
 * Compile an `approval` step (index `i` in `steps`) and where each decision
 * leads (AIP-15 `on_approve`, `on_reject`, `on_timeout`).
 *
 * A step id routes like a `branch` arm: a later sibling, exclusive, then the
 * walk resumes at the join (see {@link compileExclusiveBranch}). An outcome
 * that is not declared goes on with the next step; a timeout not declared is a
 * rejection. `$end` ends the workflow. `on_timeout` also takes `continue` (the
 * next step) and `cancel` (the run is cancelled). Anything else fails here.
 */
function compileApproval(
  steps: readonly SourceStep[],
  i: number,
  step: StepOf<"approval">,
  ctx: Ctx,
  topLevel: boolean,
): { nodes: RunStep[]; nextIdx: number } {
  const { id } = step
  const following = i + 1
  const onTimeout: unknown = step.on_timeout
  const resolveTarget = (field: string, next: string): number => {
    const idx = steps.findIndex((s) => s.id === next)
    if (idx <= i) {
      throw new WorkflowCompileError(
        `approval step '${id}' ${field} targets '${next}', which is not a later step of the same list: ` +
          `a decision can only lead forward. To ask again after a change, put the approval in a 'loop' step.`,
      )
    }
    return idx
  }
  const decisionTarget = (field: "on_approve" | "on_reject"): number | "$end" => {
    const next = decisionNext(step, field)
    if (next === undefined) return following
    if (next !== "$end") return resolveTarget(`${field}.next`, next)
    if (!topLevel) {
      throw new WorkflowCompileError(
        `approval step '${id}' ${field}.next is '$end', which is only supported for a step of the ` +
          `workflow's own list, not inside a branch arm, a 'map', 'loop' or 'parallel' body, or 'finally'`,
      )
    }
    return "$end"
  }
  const approved = decisionTarget("on_approve")
  const rejected = decisionTarget("on_reject")
  let timedOut: number | undefined
  if (onTimeout !== undefined) {
    if (typeof onTimeout !== "string" || onTimeout === "$end") {
      throw new WorkflowCompileError(
        `approval step '${id}' has an invalid 'on_timeout' (${JSON.stringify(onTimeout)}): ` +
          `it takes 'cancel', 'continue' or the id of a later step`,
      )
    }
    if (step.timeout_ms === undefined) {
      throw new WorkflowCompileError(`approval step '${id}' has 'on_timeout' but no 'timeout_ms': it would never apply`)
    }
    if (onTimeout === "continue") timedOut = following
    else if (onTimeout !== "cancel") timedOut = resolveTarget("on_timeout", onTimeout)
  }

  const own = compileStep(step, ctx) as Extract<RunStep, { kind: "approval" }>
  const node: RunStep = {
    ...own,
    ...(onTimeout === "cancel" ? { onTimeout } : {}),
    ...(approved === "$end" || rejected === "$end"
      ? {
          endsWorkflow: (d) =>
            d.approved ? approved === "$end" : rejected === "$end" && !(timedOut !== undefined && d.who === "timeout"),
        }
      : {}),
  }

  // The rejection comes last: it is the default arm, so a decision that could
  // not be read is never taken for an approval.
  const routes = [
    { when: `$steps.${id}.approved == true`, target: approved },
    ...(timedOut !== undefined ? [{ when: `$steps.${id}.who == timeout`, target: timedOut }] : []),
    { when: `$steps.${id}.approved == false`, target: rejected },
  ].filter((r): r is { when: string; target: number } => r.target !== "$end")
  const first = Math.min(steps.length, ...routes.map((r) => r.target))
  if (first > following) {
    throw new WorkflowCompileError(
      `approval step '${id}': step '${steps[following]!.id}' can never run, no decision leads to it`,
    )
  }
  if (routes.every((r) => r.target === following)) return { nodes: [node], nextIdx: following }
  const branch = {
    kind: "branch",
    id: `${id}__decision`,
    branches: routes.slice(0, -1).map((r) => ({ when: r.when, next: steps[r.target]!.id })),
    default: steps[routes.at(-1)!.target]!.id,
  } as StepOf<"branch">
  const { node: routed, joinIdx } = compileExclusiveBranch(steps, i, branch, ctx, id)
  return { nodes: [node, routed], nextIdx: joinIdx }
}

/**
 * Compile a legacy `fallthrough: true` `kind:"branch"` step (index `i` in
 * `steps`) into a nested runtime {@link BranchStep} chain: `branches[]`
 * evaluate in order, the first truthy `when` jumps to its `next` sibling and
 * falls through in document order from there (running every later arm's
 * steps too); no match jumps to `default` (or falls through to `i + 1`).
 * Every target MUST be a later sibling in this SAME list.
 */
function compileBranchChain(steps: readonly SourceStep[], i: number, branchStep: StepOf<"branch">, ctx: Ctx): RunStep {
  const branches = branchStep.branches
  const defaultTarget = branchStep.default
  if (branchStep.join !== undefined) {
    throw new WorkflowCompileError(
      `branch '${branchStep.id}' declares both 'fallthrough: true' and 'join' — a fall-through ` +
        `branch runs every later sibling, so it has no join point`,
    )
  }
  const resolveTarget = (targetId: string, label: string): number =>
    resolveBranchTarget(steps, i, targetId, label)

  const defaultIdx = defaultTarget !== undefined ? resolveTarget(defaultTarget, "default") : i + 1
  let otherwise: RunStep[] = compileSiblingsToSteps(steps.slice(defaultIdx), ctx)

  for (let k = branches.length - 1; k >= 0; k--) {
    const br = branches[k]!
    const targetIdx = resolveTarget(br.next, `branches[${k}].next`)
    const thenSteps = compileSiblingsToSteps(steps.slice(targetIdx), ctx)
    const condExpr = br.when
    const nodeId = k === 0 ? branchStep.id : `${branchStep.id}__branch${k}`
    otherwise = [
      {
        kind: "branch",
        id: nodeId,
        ...(k === 0 ? {} : { sourceId: branchStep.id }),
        cond: (b: Bindings) => evalPredicate(condExpr, b),
        then: thenSteps,
        ...(otherwise.length > 0 ? { otherwise } : {}),
      },
    ]
  }
  return otherwise[0]!
}

/** `true` when `value` already satisfies {@link OutputSchemaLike} — e.g. a
 *  zod `ZodType` a TS-authored step (`buildAgentStep` callers, `entry.mjs`)
 *  passed directly. A function-valued `safeParse` member is sufficient,
 *  since that's the only member `execAgentStep` ever calls. */
function hasSafeParse(value: unknown): value is OutputSchemaLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  )
}

/**
 * Adapt a WORKFLOW.md-authored `outputSchema` — plain JSON Schema, the only
 * shape YAML frontmatter can express — into the {@link OutputSchemaLike}
 * `execAgentStep` calls `.safeParse` on, backed by the same ajv instance
 * `validate-input.ts` already uses for run-input validation. Without this
 * adapter, a manifest-declared `outputSchema` reaches `execAgentStep` as a
 * bare object with no `safeParse` method at all, and the AIP-58 §3
 * missing-output check throws instead of validating. An uncompilable
 * schema fails HERE, at compile time, never at the runtime spawn.
 */
function compileOutputSchema(schema: unknown, stepId: string): OutputSchemaLike {
  if (!isCompilableJsonSchema(schema)) {
    throw new WorkflowCompileError(
      `agent step '${stepId}' has an invalid 'outputSchema' — not a compilable JSON Schema`,
    )
  }
  return {
    safeParse: (value: unknown) => {
      const result = validateAgainstJsonSchema(schema, value)
      return result.valid
        ? { success: true as const, data: value }
        : { success: false as const, error: { issues: result.issues } }
    },
    // F27: lets `describeOutputSchemaForPrompt` (run-workflow.ts) render the
    // EXACT WORKFLOW.md-authored schema into the agent's prompt.
    jsonSchema: schema,
  }
}

/**
 * Compile a declarative `kind:"agent"` manifest step — `{ agent: { ref },
 * prompt, adapter?, sessionRef?, sandbox?, cacheable?, policy?, outputSchema?,
 * maxRetries?, retry? }` — into a real {@link AgentStep}. `prompt` runs through the
 * same `$input`/`$steps.<id>` ref grammar as a `tool` step's `inputs`.
 * `agent.ref` resolves via `opts.agentRefs` — unresolvable (no map, or an id
 * the map doesn't have) fails HERE, at compile time, never at the runtime
 * spawn.
 */
function compileAgentStep(step: StepOf<"agent">, id: string, ctx: Ctx): AgentStep {
  const opts = ctx.opts
  const prompt = step.prompt
  if (typeof prompt !== "string" || prompt.length === 0) {
    throw new WorkflowCompileError(`agent step '${id}' needs a non-empty 'prompt'`)
  }

  // `adapter`: a literal slug, or (entry handles only, like `model`/`cwd`) a
  // run-time selector — e.g. the adapter a per-item model requires.
  // The manifest type only lists the string forms; an entry handle may carry
  // a selector, so `adapter` / `model` / `cwd` / `access` / `route` / `harness`
  // / `sandbox` / `policy` are read as the runtime step's field types.
  const rawAdapter = f<AgentStepFields["adapter"]>(step, "adapter")
  let adapter: Selector<string> | string | undefined =
    typeof rawAdapter === "string" || typeof rawAdapter === "function" ? rawAdapter : undefined
  let options: Record<string, boolean | number | string> | undefined =
    step.options !== undefined ? step.options : undefined
  let model: unknown = f<unknown>(step, "model")
  let agentTools: readonly string[] | undefined
  let agentWarnings: readonly string[] | undefined
  let agentNativeTools: "none" | "web-search" | undefined
  let instructions: string | undefined
  let resolvedAdapter: string | undefined
  let resolvedAccess: AgentStepFields["access"] | undefined
  let resolvedAuth: AgentStepFields["auth"] | undefined
  let resolvedHostModel: string | undefined
  let resolvedTurnRetry: AgentStepFields["turnRetry"] | undefined
  let harness: AgentHarness | undefined = f<AgentHarness | undefined>(step, "harness")

  const agentRef: unknown = f<{ ref?: unknown } | undefined>(step, "agent")?.ref
  if (agentRef !== undefined) {
    if (typeof agentRef !== "string" || agentRef.trim().length === 0) {
      throw new WorkflowCompileError(`agent step '${id}' has an empty 'agent.ref'`)
    }
    const resolved = opts.agentRefs ? get(opts.agentRefs, agentRef) : undefined
    if (!resolved) {
      const available = opts.agentRefs
        ? opts.agentRefs instanceof Map
          ? [...opts.agentRefs.keys()]
          : Object.keys(opts.agentRefs)
        : []
      throw new WorkflowCompileError(
        `agent step '${id}' references unknown agent ref '${agentRef}'` +
          (available.length > 0
            ? ` — available refs: ${available.join(", ")}`
            : " — no agent refs are configured for this compile (not running in an app context?)"),
      )
    }
    if (resolved.unavailable !== undefined) throw new WorkflowCompileError(`agent step '${id}': ${resolved.unavailable}`)
    // An explicit step-level declaration is the author's override; the
    // agent-ref resolution only supplies the DEFAULT.
    if (adapter === undefined) adapter = resolved.adapter
    else if (typeof adapter === "function" && resolved.adapter !== undefined) {
      // A selector that has no opinion for this item (undefined) keeps the
      // agent ref's own adapter instead of spawning with none.
      const select = adapter
      const fallback = resolved.adapter
      adapter = (b: Bindings) => select(b) ?? fallback
    }
    if (model === undefined) model = resolved.model
    resolvedAdapter = resolved.adapter
    resolvedAccess = resolved.access
    resolvedAuth = resolved.auth
    resolvedHostModel = resolved.hostModel
    resolvedTurnRetry = resolved.turnRetry
    // `resolved.options` is shaped for `resolved.adapter` specifically (e.g.
    // mastra-agent's `agent` option) — only apply it when the step ends up
    // spawning THAT adapter. A step-level `adapter:` override to a
    // DIFFERENT adapter must not inherit an option id the new adapter's own
    // manifest never declared (the spawn rejects it loudly — see F26's
    // `resolveAgentRefsForWorkflow` doc).
    // A selector adapter isn't known until run time, so it never inherits them.
    if (options === undefined && adapter === resolved.adapter) options = resolved.options
    // The agent's declared tools travel with it whatever adapter runs it —
    // they scope the host's tool gateway, not an adapter option.
    agentTools = resolved.tools
    agentNativeTools = resolved.nativeTools
    // The rest of the manifest, projected for an adapter that doesn't
    // consume it itself (`AgentRefResolution.instructions`): instructions
    // lead the step's prompt, skills fill `harness.skills` unless the step
    // pins its own, and what the harness can't honour rides as warnings.
    instructions = resolved.instructions
    let channelFallback = false
    // A channel-capable adapter's text travels on `harness.systemPrompt`
    // (→ the spawn's `appendSystemPrompt`), never in the prompt. The channel
    // was resolved for `resolved.adapter` on THIS host, so it only holds when
    // the step spawns that adapter here: a different/selector adapter or a
    // sandbox step (the box spawns its own adapter, and the host path has no
    // prompt to prefix at spawn time) falls back to the prompt prefix.
    if (resolved.systemPrompt !== undefined) {
      if (adapter === resolved.adapter && step.sandbox === undefined) {
        if (harness?.systemPrompt === undefined) {
          harness = { ...(harness ?? {}), systemPrompt: resolved.systemPrompt }
        }
      } else {
        instructions = resolved.systemPrompt
        channelFallback = true
      }
    }
    if (resolved.skills !== undefined && resolved.skills.length > 0 && harness?.skills === undefined) {
      harness = { ...(harness ?? {}), skills: resolved.skills }
    }
    const warnings = [...(resolved.warnings ?? [])]
    if (channelFallback) {
      warnings.push(
        `agent "${String(agentRef)}": the system-prompt channel resolved for "${String(resolved.adapter)}" ` +
          "does not apply to this step (other adapter or sandbox) — the AGENT.md text is delivered " +
          "as the step prompt's prefix instead.",
      )
    }
    if (warnings.length > 0) agentWarnings = warnings
  }

  // AIP-58 §3 Outcome rule: a step declaring NEITHER an output schema NOR a
  // required artifact (artifacts are P4, not checked here) has a vacuous
  // contract — its turn ending is unconditional success, and this runtime
  // can never detect a missing output for it. Warn once per step at compile
  // time (never at runtime, and never a thrown error — existing manifests
  // that never declared one keep working exactly as before).
  let outputSchema: OutputSchemaLike | undefined
  const declaredOutputSchema = step.outputSchema
  if (declaredOutputSchema === undefined) {
    console.warn(
      `[workflow-runtime] agent step '${id}' declares no output contract; AIP-58 cannot detect a missing output`,
    )
  } else if (hasSafeParse(declaredOutputSchema)) {
    // A TS-authored step (or an `entry.mjs` handle) passed a zod schema (or
    // anything else already `safeParse`-shaped) directly — use it as-is.
    outputSchema = declaredOutputSchema
  } else {
    // WORKFLOW.md YAML frontmatter can only express plain JSON Schema —
    // adapt it so `execAgentStep`'s `.safeParse` call works the same way
    // it does for a TS-authored zod schema.
    outputSchema = compileOutputSchema(declaredOutputSchema, id)
  }

  // `cwd`: a selector function (entry handles) passes through; a string
  // resolves through the same `$input`/`$steps.<id>` ref grammar as a gate
  // step's cwd (a literal path passes through unchanged).
  const rawCwd: unknown = f<unknown>(step, "cwd")
  const cwd: Selector<string> | undefined =
    typeof rawCwd === "function"
      ? (rawCwd as Selector<string>)
      : typeof rawCwd === "string"
        ? (b: Bindings) => resolveRefString(id, "cwd", rawCwd, b, "error")
        : undefined

  // What the host chose for the agent applies only while the step spawns the adapter it chose.
  const spawnsResolved = resolvedAdapter !== undefined && adapter === resolvedAdapter
  if (model === undefined && spawnsResolved && resolvedHostModel !== undefined) model = resolvedHostModel
  const stepAccess = f<AgentStepFields["access"]>(step, "access")
  const access = stepAccess !== undefined ? stepAccess : spawnsResolved ? resolvedAccess : undefined
  // `null` is the explicit opt-out of retries: it is the step's own value, not an absent one.
  const stepTurnRetry = f<AgentStepFields["turnRetry"]>(step, "turnRetry")
  const turnRetry = stepTurnRetry !== undefined ? stepTurnRetry : spawnsResolved ? resolvedTurnRetry : undefined
  const route = f<AgentStepFields["route"]>(step, "route")
  const sandbox = f<AgentStepFields["sandbox"]>(step, "sandbox")
  const retry = compileAgentRetry(step.retry, id)
  return buildAgentStep(id, {
    prompt:
      instructions !== undefined
        ? (b: Bindings) => `${instructions}\n\n${renderPrompt(prompt, b)}`
        : (b: Bindings) => renderPrompt(prompt, b),
    ...(adapter !== undefined ? { adapter } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(step.sessionRef !== undefined ? { sessionRef: step.sessionRef } : {}),
    ...(model !== undefined ? { model: model as Selector<string> | string } : {}),
    ...(access !== undefined ? { access } : {}),
    // The host's login choice never rides along with an account the step names itself, nor to another adapter.
    ...(spawnsResolved && stepAccess === undefined && resolvedAuth !== undefined ? { auth: resolvedAuth } : {}),
    ...(turnRetry !== undefined ? { turnRetry } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(step.cacheable ? { cacheable: true } : {}),
    ...(options !== undefined ? { options } : {}),
    policy: f<AgentStepFields["policy"]>(step, "policy"),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(step.maxRetries !== undefined ? { maxRetries: step.maxRetries } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(agentTools !== undefined ? { agentTools } : {}),
    ...(agentWarnings !== undefined ? { agentWarnings } : {}),
    ...(agentNativeTools !== undefined ? { agentNativeTools } : {}),
  })
}

/**
 * Compile an agent step's manifest `retry: { max_attempts, backoff?,
 * initial_ms? }` (snake_case, the same shape a gate's takes) into
 * {@link AgentStep.retry}. A camelCase object (a TS-authored or
 * `entry.mjs` step) passes through. Unset ⇒ `undefined` — the runtime's
 * {@link DEFAULT_AGENT_TRANSPORT_RETRY} then applies. Malformed values fail
 * HERE, at compile time, not on the first flake.
 */
function compileAgentRetry(raw: unknown, id: string): AgentStepRetry | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "object" || raw === null) {
    throw new WorkflowCompileError(`agent step '${id}': 'retry' must be an object { max_attempts, backoff?, initial_ms? }`)
  }
  const r = raw as Record<string, unknown>
  const maxAttempts = r.max_attempts ?? r.maxAttempts
  if (typeof maxAttempts !== "number" || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new WorkflowCompileError(`agent step '${id}': 'retry.max_attempts' must be an integer between 1 and 20`)
  }
  const backoff = r.backoff ?? "fixed"
  if (backoff !== "fixed" && backoff !== "exponential") {
    throw new WorkflowCompileError(`agent step '${id}': 'retry.backoff' must be "fixed" or "exponential"`)
  }
  const initialMs = r.initial_ms ?? r.initialMs
  if (initialMs !== undefined && (typeof initialMs !== "number" || !Number.isInteger(initialMs) || initialMs < 0)) {
    throw new WorkflowCompileError(`agent step '${id}': 'retry.initial_ms' must be a non-negative integer`)
  }
  return { maxAttempts, backoff, ...(initialMs !== undefined ? { initialMs } : {}) }
}

/**
 * Compile a declarative `kind:"gate"` manifest step — `{ command, args?,
 * cwd?, report?, timeout_ms?, retry?, on_fail? }` — into a real
 * {@link GateStep}. `command` is re-validated here (compile time) even
 * though `@agentproto/workflow`'s `defineWorkflow` already rejects an
 * empty one at LOAD time — an ENTRY-based handle that hand-builds a gate
 * step in TS bypasses that manifest-only check.
 */
function compileGateStep(step: StepOf<"gate">, id: string, hostEnv?: Record<string, string>): GateStep {
  const command = step.command
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new WorkflowCompileError(`gate step '${id}' needs a non-empty 'command'`)
  }
  const args = step.args
  const cwd = step.cwd
  const reportPath = step.report
  const timeoutMs = assertStepTimeoutMs(id, "gate", step.timeout_ms)
  const retry = step.retry
  const onFail = step.on_fail
  return {
    kind: "gate",
    id,
    command,
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(reportPath !== undefined ? { reportPath } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    // Same host environment a tool step gets; empty ⇒ nothing stamped.
    ...(hostEnv && Object.keys(hostEnv).length > 0 ? { hostEnv } : {}),
    ...(retry !== undefined
      ? {
          retry: {
            maxAttempts: retry.max_attempts,
            backoff: retry.backoff,
            ...(retry.initial_ms !== undefined ? { initialMs: retry.initial_ms } : {}),
          },
        }
      : {}),
    ...(onFail !== undefined
      ? { onFail: { reprompt: onFail.reprompt, ...(onFail.with !== undefined ? { with: onFail.with } : {}) } }
      : {}),
  }
}

function compileStep(source: SourceStep, ctx: Ctx): RunStep {
  const opts = ctx.opts
  // Entry-authored, already-built runtime steps pass through unchanged (an
  // entry.mjs step can e.g. `JSON.stringify` a prior `$steps.<id>` value in a
  // `transform`, which the `$steps.*` ref grammar alone can't do).
  // `optional` belongs to a tool step only, built or declared.
  const optionalOn = (source as { optional?: unknown; kind?: string })
  if (optionalOn.optional !== undefined && optionalOn.kind !== "tool")
    throw new WorkflowCompileError(`${optionalOn.kind} step '${(source as { id?: string }).id}' has 'optional', which only a tool step takes`)
  if (isBuiltRuntimeStep(source)) return source
  const step = source
  const id = step.id
  switch (step.kind) {
    case "tool": {
      const ref = typeof step.tool === "string" ? step.tool : step.tool.entry
      const toolId = normalizeToolId(ref)
      const tool = get(opts.tools, toolId)
      if (!tool)
        throw new WorkflowCompileError(`no tool registered for '${toolId}'`)
      const inputs: unknown = step.inputs ?? {}
      assertKnownStepRefs(inputs, ctx.knownStepIds, `tool step '${id}' inputs`, {
        makeError: (message) => new WorkflowCompileError(message),
      })
      const timeoutMs = assertStepTimeoutMs(id, "tool", step.timeout_ms)
      if (step.optional !== undefined && typeof step.optional !== "boolean")
        throw new WorkflowCompileError(`tool step '${id}' has an invalid 'optional' (${JSON.stringify(step.optional)}) — must be a boolean`)
      return {
        kind: "tool",
        id,
        tool,
        candidates: opts.candidates,
        input: (b) => resolveValue(inputs, b),
        context: opts.contextFor
          ? (b) => opts.contextFor!(toolId, b)
          : undefined,
        ...(opts.hostEnv ? { hostEnv: opts.hostEnv } : {}),
        ...(step.cacheable ? { cacheable: true } : {}),
        ...(step.optional && opts.isToolRegistered
          ? { optional: { isRegistered: () => opts.isToolRegistered!(toolId) } }
          : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }
    }

    case "map": {
      const over = step.over
      const inner = compileStepList(step.steps, `${id}__body`, ctx)
      const onError = step.onError
      const maxConsecutiveSpawnFailures = f<number | undefined>(step, "maxConsecutiveSpawnFailures")
      return {
        kind: "map",
        id,
        parallelism: step.parallelism,
        over: (b) => resolveRef(over, b) as readonly unknown[],
        body: () => inner,
        ...(onError !== undefined ? { onError } : {}),
        ...(maxConsecutiveSpawnFailures !== undefined ? { maxConsecutiveSpawnFailures } : {}),
      }
    }

    case "loop": {
      const whileExpr = step.while
      return {
        kind: "loop",
        id,
        maxIterations: step.max_iterations,
        while: (b) => evalPredicate(whileExpr, b),
        body: [compileStepList(step.steps, `${id}__body`, ctx)],
      }
    }

    case "parallel": {
      const branches = step.branches
      return {
        kind: "parallel",
        id,
        branches: branches.map((br) => ({
          id: br.id,
          steps: [compileStepList(br.steps, `${id}__${br.id}`, ctx)],
        })),
      }
    }

    case "approval": {
      const prompt = step.prompt
      const approvers = (step.approvers ?? []).map(
        (a: { role?: string; userId?: string }) => a.role ?? a.userId ?? String(a),
      )
      const artifacts = step.artifacts
      const timeoutMs = step.timeout_ms
      const card = cardSelector(ctx, id)
      return {
        kind: "approval",
        id,
        approvers,
        ...(card !== undefined ? { card } : {}),
        ...(artifacts !== undefined ? { artifacts } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        prompt: (b) => renderPrompt(prompt, b),
      }
    }

    case "suspend": {
      const resume = step.resume
      if (resume.on_timeout !== undefined && resume.on_timeout !== "fail" && resume.on_timeout !== "continue") {
        throw new WorkflowCompileError(
          `suspend step '${id}': unknown on_timeout '${resume.on_timeout}' (expected 'fail' or 'continue')`,
        )
      }
      return {
        kind: "suspend",
        id,
        on: resume.on,
        ...(resume.timeout_ms !== undefined ? { timeoutMs: resume.timeout_ms } : {}),
        ...(resume.on_timeout !== undefined ? { onTimeout: resume.on_timeout } : {}),
      }
    }

    case "subworkflow": {
      const wfId = step.workflow
      const child = opts.workflows ? get(opts.workflows, wfId) : undefined
      if (!child)
        throw new WorkflowCompileError(
          `subworkflow '${wfId}' not found — pass it in opts.workflows`,
        )
      const compiledChild = compileWorkflow(child, opts)
      // `inputs` is an optional projection into the child's `$input` — the
      // same ref grammar as a `tool` step's `inputs` (refs resolved against
      // THIS (parent) workflow's bindings). Absent ⇒ today's behavior: the
      // child runs with the parent's own workflow input, unchanged.
      const inputs: unknown = step.inputs
      if (inputs === undefined) {
        return { kind: "subworkflow", id, workflow: compiledChild }
      }
      assertKnownStepRefs(inputs, ctx.knownStepIds, `subworkflow step '${id}' inputs`, {
        makeError: (message) => new WorkflowCompileError(message),
      })
      const entries = Object.entries(inputs as Record<string, unknown>)
      return {
        kind: "subworkflow",
        id,
        workflow: compiledChild,
        // Each top-level key resolves strictly: a missing referenced field
        // throws at run time naming this step + key (no silent `undefined`).
        input: (b) => {
          const out: Record<string, unknown> = {}
          for (const [k, v] of entries)
            out[k] = resolveValueStrict(v, b, `subworkflow step '${id}' input key '${k}'`)
          return out
        },
      }
    }

    case "agent": {
      // Two shapes reach here under the same `kind:"agent"`: an ENTRY-based
      // handle's already-built runtime AgentStep (function-valued `prompt`
      // selector — nothing declarative left to resolve, pass through
      // unchanged), or a purely-declarative manifest step (`prompt` is a
      // plain string) that this compiler must turn into a real AgentStep,
      // the same way `translateStages` does for `workflow_start`. (The
      // already-built shape returned above, via `isBuiltRuntimeStep`.)
      return compileAgentStep(step, id, ctx)
    }

    case "gate":
      return compileGateStep(step, id, opts.hostEnv)

    case "artifact": {
      // Entry-based handles may pass an already-built ArtifactStep straight
      // through (function-valued key/path); a declarative WORKFLOW.md step
      // gives plain strings — `path` resolves through the same `$…`
      // ref-string grammar a gate step's `cwd` uses (a literal path passes
      // through unchanged).
      // (A function-valued one returned above, via `isBuiltRuntimeStep`.)
      const key = step.key
      const rawPath = step.path
      if (typeof key !== "string" || key.trim().length === 0) {
        throw new WorkflowCompileError(`artifact step '${id}' needs a non-empty 'key'`)
      }
      if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
        throw new WorkflowCompileError(`artifact step '${id}' needs a non-empty 'path'`)
      }
      const contentType = step.contentType
      return {
        kind: "artifact",
        id,
        key,
        path: (b: Bindings) => resolveRefString(id, "path", rawPath, b, "error"),
        ...(contentType !== undefined ? { contentType } : {}),
      }
    }

    case "branch":
      // Unreachable through the normal entry points: `compileSiblingsToSteps`
      // intercepts every `branch` step (a branch owns its arm-body siblings,
      // so it can only be compiled with the whole sibling list in view). A
      // direct call would be an internal invariant violation, not a
      // manifest problem.
      throw new WorkflowCompileError(
        `internal: branch step '${id}' reached compileStep directly — branch ` +
          `steps must be compiled via the sibling-list walker`,
      )

    default:
      throw new WorkflowCompileError(
        `unsupported step kind '${String((step as { kind?: unknown }).kind)}' (step '${id}')`,
      )
  }
}
