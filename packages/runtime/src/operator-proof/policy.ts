/**
 * `defaults.identity.anonymousOperator`: which acts (the reserved acts, `unclassified`
 * and `local_read`) a call without operator proof may no longer perform (AIP-46 rule 5).
 *
 * An absent key means {@link DEFAULT_REFUSED_ACTS}: answering an approval or a
 * permission request and confirming a pairing are closed unless the operator says otherwise.
 * `"allow"` opens every act. A list that refuses `host_exec_and_auth` or
 * `unclassified` also refuses `device_pairing`. `{ "refuse": [<acts>] }` replaces the default list
 * and refuses those acts to every caller that is not a proven operator, a
 * proven session or a verified scope (see `decision.ts`).
 *
 * Read from the config file at each call, a read being reused for one second
 * at most; a change made through `config_set` / `PATCH /config` applies to the
 * very next call (`noteAnonymousOperatorChange`).
 *
 * The file is read strictly (`loadConfig` turns a broken file into `{}`, which
 * would read as "open"): an absent file or key is "no setting" (the default list); a file that
 * cannot be read or parsed, or a value that is not fully understood, never
 * opens anything. The acts understood apply, together with the last valid
 * value. The last valid non-empty value is also kept in the daemon's state
 * directory, so a daemon that starts on a broken file still knows what was
 * closed. `problem` (a short text, never the value) is shown by `GET /identity`.
 *
 * Limit: the setting lives in the config file, like every other setting. A
 * process of the same OS user can edit that file and the state file; the
 * daemon cannot tell. What the daemon does guarantee is that no call it serves
 * changes the setting without an operator proof.
 */

import { promises as fs, readFileSync } from "node:fs"
import { join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { CONFIG_FILE_PATH } from "../config/config.js"
import { DEFAULT_REFUSED_ACTS, REFUSABLE_ACT_IDS, type ReservedAct } from "./acts.js"

export type AnonymousOperatorSetting = "allow" | { refuse: readonly ReservedAct[] }

/** What a strict read of the config found. */
export type ConfigRead = { state: "absent" } | { state: "ok"; value: unknown } | { state: "unreadable"; problem: string }

const READ_REUSE_MS = 1000
const KNOWN: ReadonlySet<string> = new Set(REFUSABLE_ACT_IDS)
const STATE_FILE = "anonymous-operator-state.json"

/** Confirming a pairing used to belong to these acts: a list that names one of them keeps it refused. */
function withPairing(refused: Set<ReservedAct>): Set<ReservedAct> {
  if (refused.has("host_exec_and_auth") || refused.has("unclassified")) refused.add("device_pairing")
  return refused
}

export interface ParsedSetting {
  refused: ReadonlySet<ReservedAct>
  /** Short descriptions, none containing the value itself. */
  problems: string[]
}

/** Pure: a raw config value -> the acts it refuses (the understood ones) and what was not understood. */
export function parseAnonymousOperator(raw: unknown): ParsedSetting {
  if (raw === undefined) return { refused: new Set(DEFAULT_REFUSED_ACTS), problems: [] }
  if (raw === "allow") return { refused: new Set(), problems: [] }
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { refuse?: unknown }).refuse)) {
    return { refused: new Set(), problems: ["value is not \"allow\" and not { refuse: [...] }"] }
  }
  const refused = new Set<ReservedAct>()
  let unknown = 0
  for (const act of (raw as { refuse: unknown[] }).refuse) {
    if (typeof act === "string" && KNOWN.has(act)) refused.add(act as ReservedAct)
    else unknown++
  }
  const problems: string[] = []
  if (unknown > 0) problems.push(`${unknown} unknown act(s) ignored`)
  // Like a strict schema: a key other than `refuse` is a problem, so the last valid value is kept with it.
  const extra = Object.keys(raw as object).filter(k => k !== "refuse").length
  if (extra > 0) problems.push(`${extra} unknown key(s) ignored`)
  return { refused: withPairing(refused), problems }
}

/** What a strict read of the config file found under `defaults.identity`. */
export type IdentityRead = { state: "absent" } | { state: "ok"; identity: Record<string, unknown> | undefined } | { state: "unreadable"; problem: string }

/** Pure: the text of the config file -> its `defaults.identity` object, or why it cannot be trusted. */
export function identityOfConfigText(text: string): IdentityRead {
  let cfg: unknown
  try {
    cfg = JSON.parse(text)
  } catch {
    return { state: "unreadable", problem: "config file is not valid JSON" }
  }
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return { state: "unreadable", problem: "config file is not an object" }
  const defaults = (cfg as { defaults?: unknown }).defaults
  if (defaults === undefined) return { state: "ok", identity: undefined }
  if (typeof defaults !== "object" || defaults === null || Array.isArray(defaults)) return { state: "unreadable", problem: "config `defaults` is not an object" }
  const identity = (defaults as { identity?: unknown }).identity
  if (identity === undefined) return { state: "ok", identity: undefined }
  if (typeof identity !== "object" || identity === null || Array.isArray(identity)) return { state: "unreadable", problem: "config `defaults.identity` is not an object" }
  return { state: "ok", identity: identity as Record<string, unknown> }
}

/** Read `defaults.identity` out of the config file, strictly: an absent file is "no setting", a file that cannot be read or parsed is never "no setting". */
export async function readIdentityStrict(): Promise<IdentityRead> {
  let text: string
  try {
    text = await fs.readFile(CONFIG_FILE_PATH(), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" }
    return { state: "unreadable", problem: "config file could not be read" }
  }
  return identityOfConfigText(text)
}

/** Same, synchronously: for a caller that cannot wait (a sync gate). */
export function readIdentityStrictSync(): IdentityRead {
  let text: string
  try {
    text = readFileSync(CONFIG_FILE_PATH(), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" }
    return { state: "unreadable", problem: "config file could not be read" }
  }
  return identityOfConfigText(text)
}

/** Read the setting out of the config file, strictly. */
export async function readConfigStrict(): Promise<ConfigRead> {
  const read = await readIdentityStrict()
  if (read.state !== "ok") return read
  return { state: "ok", value: read.identity?.anonymousOperator }
}

/** Other settings of `defaults.identity` that must re-read when this daemon changes the config. */
const changeListeners: Array<() => void> = []
export function onIdentitySettingChange(fn: () => void): void {
  changeListeners.push(fn)
}

const stateFile = (): string => join(agentprotoHome(), STATE_FILE)

async function loadState(): Promise<ReadonlySet<ReservedAct>> {
  try {
    const list = (JSON.parse(await fs.readFile(stateFile(), "utf8")) as { refuse?: unknown }).refuse
    if (Array.isArray(list)) return withPairing(new Set(list.filter((a): a is ReservedAct => typeof a === "string" && KNOWN.has(a))))
  } catch {
    // no last valid value on disk
  }
  return new Set(DEFAULT_REFUSED_ACTS)
}

/** What the state file is known to hold (sorted acts joined), once this run wrote or confirmed it. */
let savedKey: string | undefined

const keyOf = (refused: ReadonlySet<ReservedAct>): string => [...refused].sort().join(",")

/** Write the state file only when the effective set changed since the last write; in doubt (first pass, file gone), write. */
async function saveState(refused: ReadonlySet<ReservedAct>): Promise<void> {
  try {
    const key = keyOf(refused)
    if (key === savedKey) {
      if (refused.size === 0) return
      try {
        await fs.access(stateFile())
        return
      } catch {
        // the file was removed meanwhile: write it again
      }
    }
    if (refused.size === 0) {
      await fs.rm(stateFile(), { force: true })
      savedKey = key
      return
    }
    const tmp = `${stateFile()}.${process.pid}.tmp`
    await fs.mkdir(agentprotoHome(), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify({ refuse: [...refused] }), { mode: 0o600 })
    await fs.rename(tmp, stateFile())
    savedKey = key
  } catch {
    // best effort: the in-memory last valid value still holds for this run
  }
}

/** The last valid value this run has seen, when it has seen one. */
let lastValid: ReadonlySet<ReservedAct> | undefined
let cached: { at: number; refused: ReadonlySet<ReservedAct> } | undefined
let inflight: Promise<ReadonlySet<ReservedAct>> | undefined
let epoch = 0
let problem: string | undefined
let lastWarned = ""
let reader: () => Promise<ConfigRead> = readConfigStrict
let now: () => number = Date.now

function warn(text: string): void {
  if (text === lastWarned) return
  lastWarned = text
  console.warn(`[identity] defaults.identity.anonymousOperator: ${text}; the understood acts and the last valid value apply, nothing already refused is opened`)
}

async function resolve(): Promise<{ refused: ReadonlySet<ReservedAct>; problem?: string; valid?: ReadonlySet<ReservedAct> }> {
  const read = await reader()
  if (read.state === "absent") {
    const refused = new Set(DEFAULT_REFUSED_ACTS)
    return { refused, valid: refused }
  }
  if (read.state === "ok") {
    const parsed = parseAnonymousOperator(read.value)
    if (parsed.problems.length === 0) return { refused: parsed.refused, valid: parsed.refused }
    const base = lastValid ?? (await loadState())
    return { refused: new Set([...base, ...parsed.refused]), problem: parsed.problems.join(", ") }
  }
  return { refused: lastValid ?? (await loadState()), problem: read.problem }
}

/** The acts refused right now. */
export function refusedActs(): Promise<ReadonlySet<ReservedAct>> {
  if (cached && now() - cached.at < READ_REUSE_MS) return Promise.resolve(cached.refused)
  if (inflight) return inflight
  const mine = epoch
  const run: Promise<ReadonlySet<ReservedAct>> = resolve()
    .then(async r => {
      // A change made while this read ran makes it stale: it neither fills the cache nor becomes the last valid value.
      if (mine === epoch) {
        cached = { at: now(), refused: r.refused }
        problem = r.problem
        if (r.problem) warn(r.problem)
        else lastWarned = ""
        if (r.valid) {
          lastValid = r.valid
          await saveState(r.valid)
        }
        return r.refused
      }
      return refusedActs()
    })
    .finally(() => {
      if (inflight === run) inflight = undefined
    })
  inflight = run
  return run
}

/** The acts refused according to the last read, when that read is still fresh; undefined when a read is due. */
export function peekRefusedActs(): ReadonlySet<ReservedAct> | undefined {
  return cached && now() - cached.at < READ_REUSE_MS ? cached.refused : undefined
}

/** One line for the daemon's start when an explicit setting leaves a default-refused act open. */
export function openAnsweringWarning(refused: ReadonlySet<ReservedAct>): string | undefined {
  const open = DEFAULT_REFUSED_ACTS.filter(a => !refused.has(a))
  if (open.length === 0) return undefined
  return `[identity] defaults.identity.anonymousOperator leaves ${open.join(" and ")} open to calls without operator proof.`
}

/** The setting changed through this daemon: the next call reads it again, and a read already running is dropped. */
export function noteAnonymousOperatorChange(): void {
  for (const fn of changeListeners) fn()
  cached = undefined
  inflight = undefined
  epoch++
}

/** The active setting, for `GET /identity`. */
export async function anonymousOperatorSetting(): Promise<AnonymousOperatorSetting> {
  const refused = await refusedActs()
  return refused.size === 0 ? "allow" : { refuse: REFUSABLE_ACT_IDS.filter(a => refused.has(a)) }
}

/** A short text when the setting is not fully understood or readable; never the value. */
export function anonymousOperatorProblem(): string | undefined {
  return problem
}

/** Test helper. */
export function resetAnonymousOperatorPolicy(opts?: { read?: () => Promise<ConfigRead>; now?: () => number }): void {
  lastValid = undefined
  savedKey = undefined
  cached = undefined
  inflight = undefined
  epoch++
  problem = undefined
  lastWarned = ""
  now = opts?.now ?? Date.now
  reader = opts?.read ?? readConfigStrict
}
