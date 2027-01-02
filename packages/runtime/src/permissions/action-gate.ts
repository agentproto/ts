/**
 * One authoritative decision at the point where a tool is actually called.
 *
 * Three sites call {@link ActionGate.decide}: the built-in tools
 * (`tool-deny-gate.ts`, site `native`), the imported MCP tools
 * (`imported-call-gate.ts`, site `imported`) and the app tools
 * (`app-tool-approval.ts`, site `app`). They keep their own checks (deny
 * grants, hooks, approval classes); this module adds the question none of them
 * asks: "is this call a classified action, and does it have an effect?".
 *
 * Registry. A tool declares the action it performs and its effect class:
 * `none` (no effect), `effect` (has an effect) or `always-ask` (has an effect
 * and always needs a decision). The registry is the single declaration point;
 * imported tools and apps extend it through {@link ActionRegistry.declare}.
 *
 * Verdicts. `allow`, `ask` (the call has an effect and needs an explicit
 * decision) or `deny`. An effectful call with no declaration is
 * UNCLASSIFIED and is denied by the rule below, with a reason saying so.
 * There is no mandate and no ceiling here (later steps).
 *
 * Mode. `observe` (default) never changes what a site does: a call that
 * `enforce` would refuse is recorded as `would_deny` in a JSONL journal and
 * passes. `enforce` makes the same decision blocking. Nothing enables
 * `enforce` by default; `AGENTPROTO_ACTION_GATE=enforce` is the switch. The
 * default registry only lists the read-only native tools (`default-action-declarations.ts`):
 * until tools declare their actions, `enforce` refuses every other call not
 * annotated `readOnlyHint`, which is what the `observe` journal lists (each entry
 * carries its `classification`).
 * The file journal writes a repeated (kind, site, tool, session) once a minute
 * and rotates at 10 MB (renamed to `.1`, one generation; the report reads both).
 */

import { appendFileSync, createReadStream, mkdirSync, renameSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { READ_ONLY_NATIVE_TOOLS } from "./default-action-declarations.js"
import { targetMatches } from "./target-id.js"

export type ActionEffect = "none" | "effect" | "always-ask"
export type ActionGateMode = "observe" | "enforce"
export type ActionSite = "native" | "imported" | "app"
export type ActionVerdict = "allow" | "ask" | "deny"

export interface ActionDeclaration {
  /** Qualified tool id: `agentproto/<name>`, `<alias>/<tool>` or `app:<appId>/<toolId>`.
   *  A trailing `*` matches a prefix (`mail/*`). The exact id wins over a prefix. */
  tool: string
  /** The action performed, e.g. `mail:send`. */
  action: string
  effect: ActionEffect
}

export class ActionRegistry {
  private readonly exact = new Map<string, ActionDeclaration>()
  private readonly prefixes: ActionDeclaration[] = []

  declare(decl: ActionDeclaration): this {
    if (decl.tool.endsWith("*")) {
      const i = this.prefixes.findIndex(p => p.tool === decl.tool)
      if (i >= 0) this.prefixes[i] = decl
      else this.prefixes.push(decl)
    } else {
      this.exact.set(decl.tool, decl)
    }
    return this
  }

  lookup(tool: string): ActionDeclaration | undefined {
    const hit = this.exact.get(tool)
    if (hit) return hit
    let best: ActionDeclaration | undefined
    for (const p of this.prefixes) {
      if (targetMatches(p.tool, tool) && (!best || p.tool.length > best.tool.length)) best = p
    }
    return best
  }

  list(): ActionDeclaration[] {
    return [...this.exact.values(), ...this.prefixes]
  }
}

/** The registry the daemon starts with: the explicitly listed read-only native tools. */
export function createDefaultActionRegistry(): ActionRegistry {
  const registry = new ActionRegistry()
  for (const name of READ_ONLY_NATIVE_TOOLS) {
    registry.declare({ tool: `agentproto/${name}`, action: "runtime:read", effect: "none" })
  }
  return registry
}

/** How the call's effect is known: `declared-none` / `declared-effect` from the registry,
 *  `read-only-hint` from the tool's MCP annotation, `manifest-no-mutates` for an app tool
 *  that lists no `mutates`, `unclassified` when nothing says (effect unknown). */
export type ActionClassification =
  | "declared-none"
  | "declared-effect"
  | "read-only-hint"
  | "manifest-no-mutates"
  | "unclassified"

export interface ActionDecisionInput {
  site: ActionSite
  /** Qualified tool id (see {@link ActionDeclaration.tool}). */
  tool: string
  callerSessionId?: string | undefined
  /** Refusal already computed by the site's own deny grants; always blocks. */
  grantRefusal?: string | undefined
  /** The tool's MCP `readOnlyHint` annotation when the call site can read it. `true` classifies
   *  an undeclared tool as no effect. */
  readOnlyHint?: boolean | undefined
  /** App tools only: the tool's own `mutates` list, used when it is not declared. */
  mutates?: readonly string[] | undefined
}

export interface ActionDecision {
  /** The verdict the site must apply. In `observe`, never `deny` for an unclassified call. */
  verdict: ActionVerdict
  reason?: string
  /** Why the call is refused or would be: `grant` | `unclassified`. */
  source?: "grant" | "unclassified"
  action?: string
  effect?: ActionEffect | "unclassified"
  classification?: ActionClassification
  mode: ActionGateMode
  /** True when `observe` let through a call `enforce` would refuse. */
  wouldDeny: boolean
}

export interface ActionJournalEntry {
  t: string
  kind: "would_deny" | "deny" | "bypass"
  site: ActionSite
  tool: string
  session?: string
  action?: string
  effect?: string
  classification?: ActionClassification
  reason: string
  mode: ActionGateMode
}

export interface ActionJournal {
  append(entry: ActionJournalEntry): void
}

export function defaultActionJournalPath(): string {
  return join(agentprotoHome(), "action-decisions.jsonl")
}

/** At this size the journal is renamed to `<path>.1` (one generation) and restarts. */
const JOURNAL_MAX_BYTES = 10 * 1024 * 1024
/** The same (kind, site, tool, session) is written once per window. */
const JOURNAL_DEDUPE_MS = 60_000

export function createFileActionJournal(
  path = defaultActionJournalPath(),
  opts: { maxBytes?: number; dedupeMs?: number } = {},
): ActionJournal {
  const maxBytes = opts.maxBytes ?? JOURNAL_MAX_BYTES
  const dedupeMs = opts.dedupeMs ?? JOURNAL_DEDUPE_MS
  const lastWritten = new Map<string, number>()
  let bytes: number | undefined
  return {
    append(entry) {
      try {
        const key = `${entry.kind}|${entry.site}|${entry.tool}|${entry.session ?? ""}`
        const at = Date.parse(entry.t)
        const prev = lastWritten.get(key)
        if (prev !== undefined && at - prev < dedupeMs) return
        if (lastWritten.size > 5000) lastWritten.clear()
        lastWritten.set(key, at)
        const line = `${JSON.stringify(entry)}\n`
        bytes ??= (() => {
          try {
            return statSync(path).size
          } catch {
            return 0
          }
        })()
        mkdirSync(dirname(path), { recursive: true })
        if (bytes > 0 && bytes + Buffer.byteLength(line) > maxBytes) {
          renameSync(path, `${path}.1`)
          bytes = 0
        }
        appendFileSync(path, line)
        bytes += Buffer.byteLength(line)
      } catch {
        // The journal never breaks a tool call.
      }
    },
  }
}

export interface ActionGate {
  readonly mode: ActionGateMode
  readonly registry: ActionRegistry
  decide(input: ActionDecisionInput): ActionDecision
  /** Same decision as `decide`, but with no journal line. */
  peek?(input: ActionDecisionInput): ActionDecision
  /** Record a call that ran under a user's `bypass` setting: no verdict was
   *  consulted, so the journal line is the audit trail. */
  bypassed?(input: { site: ActionSite; tool: string; callerSessionId?: string | undefined }): void
}

export function resolveActionGateMode(env: NodeJS.ProcessEnv = process.env): ActionGateMode {
  return env.AGENTPROTO_ACTION_GATE?.trim().toLowerCase() === "enforce" ? "enforce" : "observe"
}

export function createActionGate(
  opts: { mode?: ActionGateMode; registry?: ActionRegistry; journal?: ActionJournal; now?: () => Date } = {},
): ActionGate {
  const mode = opts.mode ?? resolveActionGateMode()
  const registry = opts.registry ?? createDefaultActionRegistry()
  const journal = opts.journal
  const now = opts.now ?? (() => new Date())

  const record = (kind: ActionJournalEntry["kind"], input: ActionDecisionInput, d: ActionDecision): void => {
    journal?.append({
      t: now().toISOString(),
      kind,
      site: input.site,
      tool: input.tool,
      ...(input.callerSessionId ? { session: input.callerSessionId } : {}),
      ...(d.action ? { action: d.action } : {}),
      ...(d.effect ? { effect: d.effect } : {}),
      ...(d.classification ? { classification: d.classification } : {}),
      reason: d.reason ?? "",
      mode,
    })
  }

  const compute = (input: ActionDecisionInput): ActionDecision => {
    if (input.grantRefusal) {
      return { verdict: "deny", reason: input.grantRefusal, source: "grant", mode, wouldDeny: false }
    }
    const decl = registry.lookup(input.tool)
    if (decl) {
      if (decl.effect === "none") {
        return { verdict: "allow", action: decl.action, effect: "none", classification: "declared-none", mode, wouldDeny: false }
      }
      return { verdict: "ask", action: decl.action, effect: decl.effect, classification: "declared-effect", mode, wouldDeny: false }
    }
    if (input.readOnlyHint === true) {
      return { verdict: "allow", effect: "none", classification: "read-only-hint", mode, wouldDeny: false }
    }
    if (input.site === "app" && input.mutates && input.mutates.length === 0) {
      return { verdict: "allow", effect: "none", classification: "manifest-no-mutates", mode, wouldDeny: false }
    }
    const reason = `${input.tool} is an unclassified action: no action is declared for it (site ${input.site})`
    const d: ActionDecision = { verdict: "deny", reason, source: "unclassified", effect: "unclassified", classification: "unclassified", mode, wouldDeny: true }
    if (mode === "enforce") return { ...d, wouldDeny: false }
    return { ...d, verdict: "allow" }
  }

  return {
    mode,
    registry,
    decide(input) {
      const d = compute(input)
      if (input.grantRefusal) {
        record("deny", input, d)
      } else if (d.source === "unclassified") {
        record(mode === "enforce" ? "deny" : "would_deny", input, { ...d, wouldDeny: true, verdict: mode === "enforce" ? "deny" : "allow" })
      }
      return d
    },
    peek(input) {
      return compute(input)
    },
    bypassed(input) {
      journal?.append({
        t: now().toISOString(),
        kind: "bypass",
        site: input.site,
        tool: input.tool,
        ...(input.callerSessionId ? { session: input.callerSessionId } : {}),
        reason: "the owner's bypass setting ran this call without a verdict and without a prompt",
        mode,
      })
    },
  }
}

let installed: ActionGate | undefined

/** Install the daemon's gate (app tools, which have no options path, read it). Undefined = none. */
export function installActionGate(gate: ActionGate | undefined): void {
  installed = gate
}

export function installedActionGate(): ActionGate | undefined {
  return installed
}

export interface ActionReport {
  windowMs: number
  total: number
  byKind: Record<string, number>
  bySite: Record<string, number>
  byTool: Record<string, number>
  recent: ActionJournalEntry[]
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function ingestActionLine(line: string, windowMs: number, now: number, report: ActionReport): void {
  if (!line) return
  let e: ActionJournalEntry
  try {
    e = JSON.parse(line) as ActionJournalEntry
  } catch {
    return
  }
  const at = Date.parse(e.t)
  if (typeof e.tool !== "string" || typeof e.kind !== "string" || !Number.isFinite(at) || at < now - windowMs) return
  report.total++
  report.byKind[e.kind] = (report.byKind[e.kind] ?? 0) + 1
  report.bySite[e.site] = (report.bySite[e.site] ?? 0) + 1
  report.byTool[e.tool] = (report.byTool[e.tool] ?? 0) + 1
  report.recent.push(e)
  if (report.recent.length > 50) report.recent.shift()
}

/** Fold the journal's lines of the last `windowMs` into a report. Tolerant of torn lines. */
export function aggregateActionJournal(text: string, windowMs: number, now = Date.now()): ActionReport {
  const report: ActionReport = { windowMs, total: 0, byKind: {}, bySite: {}, byTool: {}, recent: [] }
  for (const line of text.split("\n")) {
    ingestActionLine(line, windowMs, now, report)
  }
  return report
}

async function foldActionJournalFile(path: string, windowMs: number, now: number, report: ActionReport): Promise<void> {
  let stream: ReturnType<typeof createReadStream> | undefined
  try {
    stream = createReadStream(path, { encoding: "utf8", highWaterMark: 64 * 1024 })
  } catch {
    return
  }
  let carry = ""
  let sinceYield = 0
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      const text = carry + chunk
      const parts = text.split("\n")
      carry = parts.pop() ?? ""
      for (const line of parts) {
        ingestActionLine(line, windowMs, now, report)
      }
      sinceYield += parts.length
      if (sinceYield >= 1024) {
        sinceYield = 0
        await yieldToEventLoop()
      }
    }
    if (carry) ingestActionLine(carry, windowMs, now, report)
  } catch {
    // tolerate read errors (missing, mid-read) like before
  } finally {
    stream.destroy()
  }
}

/** Read the rotated generation (`.1`, older) then the live journal and fold them into a report.
 *  Streams the files in chunks so a large journal never blocks the event loop or sits in memory whole. */
export async function readActionReport(windowMs: number, opts: { path?: string; now?: number } = {}): Promise<ActionReport> {
  const path = opts.path ?? defaultActionJournalPath()
  const now = opts.now ?? Date.now()
  const report: ActionReport = { windowMs, total: 0, byKind: {}, bySite: {}, byTool: {}, recent: [] }
  for (const file of [`${path}.1`, path]) {
    await foldActionJournalFile(file, windowMs, now, report)
  }
  return report
}
