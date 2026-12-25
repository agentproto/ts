/**
 * How a browser-facing route accepted a call that carried no daemon token, and
 * `defaults.identity.originAsToken`: whether an allowed `Origin`, a same-origin
 * read from a daemon page, or a widget token may stand in for the token.
 *
 * `"allow"` (the default, and what an absent key means): they may, as before.
 * `"refuse"`: `Origin` and `Sec-Fetch-Site`/`Referer` no longer replace the
 * token; a valid operator proof or paired-device proof does (a session proof does not: closing never opens a route a session has not today). `Origin` keeps
 * its one other role, refusing a foreign page (`guardBrowserOrigin`, unchanged).
 * A widget token (`?et=`) is still accepted and is counted apart.
 *
 * Read from the config file with the same rigour as `anonymousOperator`
 * (`policy.ts`: strict read, a file that cannot be read never opens what was
 * closed, the last valid value is kept and written to the state directory),
 * reused for 1 second at most. The read is synchronous because the gate that
 * asks is.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { join } from "node:path"

import { routeTemplate } from "../http/request-timing.js"
import { agentprotoHome } from "../agentproto-home.js"
import { onIdentitySettingChange, readIdentityStrictSync } from "./policy.js"

export type OriginAsTokenSetting = "allow" | "refuse"
export type AcceptancePath = "token" | "proof" | "origin" | "same_origin" | "widget"

/** What the host saw of the request, for the branches that need its own state. */
export interface AcceptanceFacts {
  /** An `Origin` of the allowed list. */
  origin: boolean
  /** A valid widget embed token in the URL. */
  widget: boolean
  /** A same-origin read from one of the daemon's own app pages. */
  sameOrigin: boolean
}

const READ_REUSE_MS = 1000
const STATE_FILE = "origin-as-token-state.json"
/** The most distinct route labels kept per path; the rest count under `other`. */
export const MAX_ACCEPTANCE_LABELS = 64

const stateFile = (): string => join(agentprotoHome(), STATE_FILE)

/** Pure: a raw config value -> the setting and what was not understood. */
export function parseOriginAsToken(raw: unknown): { value: OriginAsTokenSetting; problem?: string } {
  if (raw === undefined || raw === "allow") return { value: "allow" }
  if (raw === "refuse") return { value: "refuse" }
  return { value: "allow", problem: "value is not \"allow\" and not \"refuse\"" }
}

function loadState(): boolean {
  try {
    return (JSON.parse(readFileSync(stateFile(), "utf8")) as { refuse?: unknown }).refuse === true
  } catch {
    return false
  }
}

let savedRefuse: boolean | undefined
function saveState(refuse: boolean): void {
  if (refuse === savedRefuse) return
  try {
    if (!refuse) rmSync(stateFile(), { force: true })
    else {
      mkdirSync(agentprotoHome(), { recursive: true })
      const tmp = `${stateFile()}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ refuse: true }), { mode: 0o600 })
      renameSync(tmp, stateFile())
    }
    savedRefuse = refuse
  } catch {
    // best effort: the in-memory last valid value still holds for this run
  }
}

let lastValid: boolean | undefined
let cached: { at: number; closed: boolean } | undefined
let problem: string | undefined
let lastWarned = ""
let now: () => number = Date.now
let reader: typeof readIdentityStrictSync = readIdentityStrictSync

function warn(text: string): void {
  if (text === lastWarned) return
  lastWarned = text
  console.warn(`[identity] defaults.identity.originAsToken: ${text}; the last valid value applies, nothing already refused is opened`)
}

function resolve(): { closed: boolean; problem?: string; valid?: boolean } {
  const read = reader()
  if (read.state === "absent") return { closed: false, valid: false }
  if (read.state === "ok") {
    const parsed = parseOriginAsToken(read.identity?.originAsToken)
    const closed = parsed.value === "refuse"
    if (parsed.problem === undefined) return { closed, valid: closed }
    // Not understood: what was closed stays closed.
    return { closed: lastValid ?? loadState(), problem: parsed.problem }
  }
  return { closed: lastValid ?? loadState(), problem: read.problem }
}

/** Is `Origin` (and the same-origin read) refused as a replacement for the token right now? */
export function originAsTokenClosed(): boolean {
  if (cached && now() - cached.at < READ_REUSE_MS) return cached.closed
  const r = resolve()
  cached = { at: now(), closed: r.closed }
  problem = r.problem
  if (r.problem) warn(r.problem)
  else lastWarned = ""
  if (r.valid !== undefined) {
    lastValid = r.valid
    saveState(r.valid)
  }
  return r.closed
}

/** The setting as `GET /identity` shows it. */
export function originAsTokenSetting(): OriginAsTokenSetting {
  return originAsTokenClosed() ? "refuse" : "allow"
}

/** A short text when the setting is not fully understood or readable; never the value. */
export function originAsTokenProblem(): string | undefined {
  originAsTokenClosed()
  return problem
}

/** The setting changed through this daemon: the next call reads it again. */
export function noteOriginAsTokenChange(): void {
  cached = undefined
}
onIdentitySettingChange(noteOriginAsTokenChange)

interface PathCounts {
  total: number
  /** Route template -> calls (never an identifier). */
  via: Record<string, number>
}
const acceptances = new Map<AcceptancePath, PathCounts>()
const noted = new WeakMap<IncomingMessage, Set<AcceptancePath>>()

function count(req: IncomingMessage, path: AcceptancePath): void {
  // One count per request and path: a handler may ask the gate more than once.
  const seen = noted.get(req) ?? new Set<AcceptancePath>()
  if (seen.has(path)) return
  seen.add(path)
  noted.set(req, seen)
  const c = acceptances.get(path) ?? { total: 0, via: {} }
  c.total++
  const label = `${req.method ?? "GET"} ${routeTemplate(req.url ?? "/")}`
  const key = Object.prototype.hasOwnProperty.call(c.via, label) || Object.keys(c.via).length < MAX_ACCEPTANCE_LABELS ? label : "other"
  c.via[key] = (c.via[key] ?? 0) + 1
  acceptances.set(path, c)
}

/** Record that a gate accepted `req` by `path`, and say "ok" (the value `checkSessionsToken` gives). */
export function acceptedBy(req: IncomingMessage, path: AcceptancePath): "ok" {
  try {
    count(req, path)
  } catch {
    // counting is observation: it never changes the answer
  }
  return "ok"
}

/** The caller proof of a request, given by `request.ts` when it loads (it imports this module, so this one cannot import it). None given: no proof stands in for the token. */
let proofKindOf: ((req: IncomingMessage) => string) | undefined
export function configureProofKindOf(fn: (req: IncomingMessage) => string): void {
  proofKindOf = fn
}

/**
 * The path a call with no daemon token is accepted by, or undefined.
 *
 * Setting absent or `"allow"`: exactly the branches there were (an allowed
 * `Origin`, a widget token, a same-origin read), and a proof is not consulted.
 * `"refuse"`: a valid operator or paired-device proof, else a widget token.
 */
export function acceptedWithoutToken(req: IncomingMessage, facts: AcceptanceFacts): "ok" | undefined {
  if (!originAsTokenClosed()) {
    if (facts.origin) return acceptedBy(req, "origin")
    if (facts.widget) return acceptedBy(req, "widget")
    if (facts.sameOrigin) return acceptedBy(req, "same_origin")
    return undefined
  }
  let kind: string | undefined
  try {
    kind = proofKindOf?.(req)
  } catch {
    kind = undefined
  }
  // Only the operator and a paired device stand in for the token: a session, a scope, a claim or an app device never do.
  if (kind === "operator" || kind === "paired") return acceptedBy(req, "proof")
  if (facts.widget) return acceptedBy(req, "widget")
  return undefined
}

/** What `GET /identity` shows: per path, how many calls and through which routes; with the setting. */
export function tokenlessAcceptancesReport(): { originAsToken: OriginAsTokenSetting; originAsTokenProblem: string | null; acceptedWithoutToken: Record<string, PathCounts> } {
  const out: Record<string, PathCounts> = {}
  for (const [path, c] of acceptances) out[path] = { total: c.total, via: { ...c.via } }
  return { originAsToken: originAsTokenSetting(), originAsTokenProblem: originAsTokenProblem() ?? null, acceptedWithoutToken: out }
}

/** Test helper. */
export function resetOriginAcceptance(opts?: { read?: typeof readIdentityStrictSync; now?: () => number }): void {
  acceptances.clear()
  lastValid = undefined
  savedRefuse = undefined
  cached = undefined
  problem = undefined
  lastWarned = ""
  now = opts?.now ?? Date.now
  reader = opts?.read ?? readIdentityStrictSync
}
