/**
 * What a session is refused because a session that launched it is refused it, and whether that is enforced yet.
 *
 * `tools.inheritDeny` has two values: `report` (the default: nothing is blocked; one line per session and tool says what would
 * have been refused) and `on` (the refusal applies). Only the operator can change it (`config-tools.ts`, operator-only keys).
 * Nothing here reads a config file unless a session actually inherits a refusal, so a session with none pays one map lookup.
 */

import type { Grant } from "@agentproto/policy"
import { CONFIG_FILE_PATH } from "../config/config.js"
import { readConfigStrict } from "../approvals/call-gate/daemon.js"
import { inheritedRefusalsOf, unionGrants, type RefusalRow } from "../sessions/inherited-refusals.js"
import { spawningCallerContext } from "../spawn/caller-context.js"
import { toolDenyRefusal } from "./tool-deny-refusal.js"

export type InheritDenyMode = "report" | "on"

/** What a gate needs to know about one session's inherited refusals; read at the call. */
export interface InheritedRefusals {
  /** The refusals inherited right now (empty when none). */
  grants(): readonly Grant[]
  mode(): Promise<InheritDenyMode>
  report(line: string): void
}

let lastMode: InheritDenyMode | undefined
let warnedUnreadable = false
/** For tests: forget the last value read and the line written about an unreadable file. */
export function resetInheritDenyMode(): void {
  lastMode = undefined
  warnedUnreadable = false
}

/**
 * `on` only when the operator wrote it. A file that cannot be read keeps the last value read (the setting does not flip because
 * the file is being rewritten or was damaged), and is `report` only if it was never read; one line says so. An absent file is `report`.
 */
export async function configuredInheritDenyMode(path: string = CONFIG_FILE_PATH()): Promise<InheritDenyMode> {
  const cfg = await readConfigStrict(path)
  if (cfg === "unreadable") {
    if (!warnedUnreadable) {
      warnedUnreadable = true
      console.warn(`[inherit-deny] the config file cannot be read: tools.inheritDeny stays ${lastMode ?? "report"} until it can`)
    }
    return lastMode ?? "report"
  }
  warnedUnreadable = false
  lastMode = (cfg as { tools?: { inheritDeny?: unknown } }).tools?.inheritDeny === "on" ? "on" : "report"
  return lastMode
}

/** For tests: the setting as last read (`report` until it was read), which shows whether a call read the config file. */
export function inheritDenyModeNow(): InheritDenyMode {
  return lastMode ?? "report"
}

const reported = new Set<string>()
const REPORTED_MAX = 5000
function reportOnce(line: (l: string) => void, sessionId: string | undefined, tool: string): void {
  const key = `${sessionId ?? ""}\u0000${tool}`
  if (reported.has(key)) return
  if (reported.size >= REPORTED_MAX) reported.clear()
  reported.add(key)
  line(`[inherit-deny] report: ${tool} would be refused to session ${sessionId ?? "(none)"} because a session that launched it is refused it; nothing was blocked`)
}
/** For tests: forget which lines were already written. */
export function resetInheritDenyReport(): void {
  reported.clear()
}

/** What a call knows of the refusals its session inherits, read once for the call: the chain walked once, the setting read once. */
export interface InheritedNow {
  readonly grants: readonly Grant[]
  readonly mode: InheritDenyMode
  report(line: string): void
}

/** The refusals the session inherits right now and the setting, or undefined when it inherits nothing (then no config is read). `grants` is the chain when the caller already walked it. */
export async function readInheritedNow(inherited: InheritedRefusals | undefined, grants: readonly Grant[] = inherited?.grants() ?? []): Promise<InheritedNow | undefined> {
  if (inherited === undefined || grants.length === 0) return undefined
  return { grants, mode: await inherited.mode(), report: l => inherited.report(l) }
}

/**
 * The grants a call is judged against: the session's own, plus what it inherits when the setting is `on` (each refusal once).
 * Under `report` the inherited refusals are only looked at, and one line is written the first time a tool would have been refused.
 */
export function grantsForCall(input: {
  own: readonly Grant[]
  inherited: InheritedNow | undefined
  tool: string
  sessionId: string | undefined
}): readonly Grant[] {
  const now = input.inherited
  if (now === undefined) return input.own
  if (now.mode === "on") return unionGrants(input.own, now.grants)
  if (toolDenyRefusal(input.own, input.tool, input.sessionId) === undefined && toolDenyRefusal(now.grants, input.tool, input.sessionId) !== undefined) {
    reportOnce(now.report, input.sessionId, input.tool)
  }
  return input.own
}

/** The inherited refusals of one session, read from the registry at each call. */
export function inheritedFor(
  sessions: { get(id: string): RefusalRow | undefined },
  sessionId: string | undefined,
  deps: { mode?: () => Promise<InheritDenyMode>; report?: (line: string) => void } = {},
): InheritedRefusals | undefined {
  if (sessionId === undefined) return undefined
  return {
    // a session still starting has no row yet: what its spawn staged stands in for it
    grants: () => inheritedRefusalsOf(sessionId, id => sessions.get(id) ?? spawningCallerContext(id)),
    mode: deps.mode ?? configuredInheritDenyMode,
    report: deps.report ?? (line => console.warn(line)),
  }
}

/** Under `report`, says once that a refusal inherited by a session behind a run would have refused `tool`, when its own do not. Never blocks. */
export function noteInheritedForRun(own: readonly Grant[], inherited: readonly Grant[], tool: string, sessionId: string, mode: InheritDenyMode): void {
  if (inherited.length === 0 || mode === "on") return
  if (toolDenyRefusal(own, tool, sessionId) === undefined && toolDenyRefusal(inherited, tool, sessionId) !== undefined) reportOnce(l => console.warn(l), sessionId, tool)
}

/** What a door hands the code that judges a call for a session: its own refusals as they are now, and what it inherits as one call reads it. */
export interface CallerRefusals {
  readonly denyGrants: readonly Grant[] | undefined
  readonly inherited?: InheritedNow
}

/** The refusals of a session for the call being made now (the chain and the setting read once). A session that inherits nothing reads no config. */
export async function callerRefusalsNow(
  own: readonly Grant[] | undefined,
  sessions: { get(id: string): RefusalRow | undefined },
  sessionId: string | undefined,
): Promise<CallerRefusals> {
  const inherited = sessionId === undefined ? undefined : await readInheritedNow(inheritedFor(sessions, sessionId))
  return { denyGrants: own, ...(inherited ? { inherited } : {}) }
}

/** The grants `tool` is judged against for a caller: its own, plus what it inherits when the setting is `on` (under `report`, a line says what would have been refused). */
export function grantsOfCaller(caller: { denyGrants?: readonly Grant[] | undefined; inherited?: InheritedNow | undefined } | undefined, tool: string, sessionId: string | undefined): readonly Grant[] {
  return grantsForCall({ own: caller?.denyGrants ?? [], inherited: caller?.inherited, tool, sessionId })
}

/**
 * A session's own refusals, and the ones it inherits when the setting is `on`: for the places that hide a tool, a skill or a
 * detach rather than judge one call. Under `report` nothing is added (there is no call to write a line about). A session with
 * nothing inherited costs one chain read and no config read.
 */
export async function denyGrantsWithInherited(
  own: readonly Grant[] | undefined,
  sessions: { get(id: string): RefusalRow | undefined },
  sessionId: string | undefined,
): Promise<readonly Grant[] | undefined> {
  if (sessionId === undefined) return own
  const inherited = inheritedRefusalsOf(sessionId, id => sessions.get(id) ?? spawningCallerContext(id))
  if (inherited.length === 0) return own
  return (await configuredInheritDenyMode()) === "on" ? unionGrants(own, inherited) : own
}
