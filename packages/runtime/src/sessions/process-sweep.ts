/**
 * Process teardown for an ENDED session: whatever the session started that
 * is still running gets SIGTERM, a bounded grace, then SIGKILL.
 *
 * The adapter's own close path (`terminateChildTree` in `@agentproto/harness`)
 * already walks the adapter's tree by ppid, but a ppid walk only reaches
 * processes still attached to that tree when the session ends. An agent shell
 * routinely detaches work: `pnpm exec vite &`, `nohup … &`, a subshell that
 * exits after backgrounding, a tool that calls `setsid`. Those processes are
 * reparented to init (or to a Linux subreaper) the moment their parent shell
 * exits, long before the session stops, and no walk from the adapter's pid can
 * find them again. They then run for hours: dev servers on ports, `esbuild
 * --service` helpers, watchers. Many ignore SIGTERM.
 *
 * What does survive reparenting is the environment: the registry stamps
 * `AGENTPROTO_SESSION_ID=<id>` on every process it spawns for a session
 * (`SESSION_ID_ENV`, assigned last so it cannot be forged), and every
 * descendant inherits it. So at session end this module:
 *
 *   1. reads the process table once;
 *   2. takes the session's still-live root pids (a command/PTY child that
 *      ignored SIGTERM) and everything below them;
 *   3. reads the environment of same-uid processes outside the daemon's own
 *      tree (macOS: only those reparented to launchd, ppid 1; Linux: all of
 *      them, a cheap `/proc/<pid>/environ` read, since a subreaper may have
 *      adopted them) and keeps those whose marker names the ended session and
 *      that started before it ended, plus everything below them. A candidate
 *      whose environment is hidden (macOS does that for Apple-signed binaries
 *      such as a wrapping `sh`) gets its own subtree read in a second pass;
 *   4. SIGTERMs the lot, polls until gone or `graceMs`, re-walks survivors
 *      for anything they spawned meanwhile, and SIGKILLs what is left.
 *
 * The start-time guard keeps a session that is resumed under the same id
 * (lazy resume after an idle reap or a crash) from losing processes it
 * started after the end being cleaned up. The daemon itself is never a
 * candidate. Windows is a no-op (no `ps`, no env reads).
 *
 * Two drivers share one selection: an async one for the per-session end
 * paths, and a sync one for the registry's shutdown, which can run from a
 * Node `exit` handler where nothing can be awaited.
 */

import { execFile, execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { descendantsOf } from "@agentproto/harness"
import { parsePsTable, psArgs, type ProcRow } from "../host/process-stats.js"
import { SESSION_ID_ENV } from "../session-env.js"

/** One session to sweep. */
export interface SessionSweepTarget {
  sessionId: string
  /** When the session ended (ms since epoch). Only marked processes started
   *  at or before this instant are taken. */
  endedAtMs: number
  /** Pids the registry spawned for the session that may still be alive
   *  (a command/PTY child that ignored SIGTERM). Their whole subtree is
   *  taken by ancestry, marker or not. */
  rootPids?: readonly number[]
}

/** One process the sweep signalled. */
export interface SweptProcess {
  pid: number
  sessionId: string
  args: string
}

export interface SessionSweepResult {
  /** Every process that was sent SIGTERM. */
  signalled: SweptProcess[]
  /** The subset still alive after the grace period, sent SIGKILL. */
  killed: SweptProcess[]
}

export interface SessionSweepSelectInput {
  table: readonly ProcRow[]
  targets: readonly SessionSweepTarget[]
  /** `pid → session id` markers read from candidate environments. */
  markers: ReadonlyMap<number, string>
  daemonPid: number
  nowMs: number
}

/** The marker's value in an environment block (NUL- or space-separated).
 *  On macOS `ps -E` prints the command line first and the environment after
 *  it, so the LAST occurrence is the real environment entry. */
export function sessionMarkerFrom(text: string): string | undefined {
  const re = new RegExp(`(?:^|[\\s\\0])${SESSION_ID_ENV}=([A-Za-z0-9_-]+)`, "g")
  let last: string | undefined
  for (let m = re.exec(text); m; m = re.exec(text)) last = m[1]
  return last
}

/** Pids in the daemon's own tree (the daemon included). */
function daemonTree(table: readonly ProcRow[], daemonPid: number): Set<number> {
  return new Set([daemonPid, ...descendantsOf(daemonPid, table)])
}

/**
 * Same-uid processes whose environment is worth reading: outside the
 * daemon's tree, not init itself. On macOS only processes reparented to
 * launchd (ppid 1) qualify, because reading every environment there is a
 * `ps -E` over the whole user session; on Linux the read is a cheap
 * `/proc` file and a subreaper (systemd --user, a container init) may be
 * the adopter, so every outside process qualifies.
 */
export function sweepEnvCandidates(
  table: readonly ProcRow[],
  daemonPid: number,
  uid: number | undefined,
  platform: NodeJS.Platform = process.platform,
): number[] {
  const inDaemon = daemonTree(table, daemonPid)
  return table
    .filter(r => r.pid > 1 && !inDaemon.has(r.pid))
    .filter(r => uid === undefined || r.uid === uid)
    .filter(r => platform === "linux" || r.ppid <= 1)
    .map(r => r.pid)
}

/**
 * Second read: the same-uid descendants (outside the daemon tree) of first
 * candidates whose environment came back hidden. On macOS a detached
 * `sh -c 'node …'` leaves an Apple-signed `sh` adopted by launchd with its
 * environment unreadable, while the node child under it (not itself a ppid-1
 * process) carries a readable marker. Cheap: only the subtrees of hidden
 * roots, a few dozen pids on a busy host.
 */
export function hiddenRootDescendants(
  table: readonly ProcRow[],
  firstCandidates: readonly number[],
  readable: ReadonlySet<number>,
  daemonPid: number,
  uid: number | undefined,
): number[] {
  const inDaemon = daemonTree(table, daemonPid)
  const first = new Set(firstCandidates)
  const uidOf = new Map(table.map(r => [r.pid, r.uid]))
  const out = new Set<number>()
  for (const root of firstCandidates) {
    if (readable.has(root)) continue
    for (const pid of descendantsOf(root, table)) {
      if (first.has(pid) || inDaemon.has(pid)) continue
      if (uid !== undefined && uidOf.get(pid) !== uid) continue
      out.add(pid)
    }
  }
  return [...out]
}

function mergeReads(a: EnvRead, b: EnvRead): Map<number, string> {
  return new Map([...a.markers, ...b.markers])
}

/** Which processes to signal for `targets`, as `pid → session id`. Pure. */
export function selectSessionProcesses(input: SessionSweepSelectInput): Map<number, string> {
  const { table, targets, markers, daemonPid, nowMs } = input
  const alive = new Set(table.map(r => r.pid))
  const out = new Map<number, string>()
  const take = (pid: number, sessionId: string): void => {
    if (pid <= 1 || pid === daemonPid || out.has(pid)) return
    out.set(pid, sessionId)
    for (const kid of descendantsOf(pid, table)) {
      if (kid !== daemonPid && !out.has(kid)) out.set(kid, sessionId)
    }
  }
  const byId = new Map(targets.map(t => [t.sessionId, t]))
  for (const t of targets) {
    for (const root of t.rootPids ?? []) if (alive.has(root)) take(root, t.sessionId)
  }
  for (const row of table) {
    const sessionId = markers.get(row.pid)
    const target = sessionId !== undefined ? byId.get(sessionId) : undefined
    if (!target) continue
    // `etime` is whole seconds: the earliest the process can have started.
    const earliestStartMs = nowMs - (row.elapsedSec + 1) * 1000
    if (earliestStartMs > target.endedAtMs) continue
    take(row.pid, target.sessionId)
  }
  return out
}

// ── I/O seams ───────────────────────────────────────────────────────

/** What an environment read found: the session marker per pid, and which
 *  pids had a readable environment at all (macOS hides the environment of
 *  Apple-signed binaries such as `sh` or `sleep` from `ps -E`). */
export interface EnvRead {
  markers: Map<number, string>
  readable: Set<number>
}

export interface SessionSweepIo {
  listProcesses(): Promise<ProcRow[]>
  readMarkers(pids: readonly number[]): Promise<EnvRead>
  kill(pid: number, signal: NodeJS.Signals): boolean
  isAlive(pid: number): boolean
}

export interface SessionSweepIoSync {
  listProcesses(): ProcRow[]
  readMarkers(pids: readonly number[]): EnvRead
  kill(pid: number, signal: NodeJS.Signals): boolean
  isAlive(pid: number): boolean
}

export interface SessionSweepOptions {
  /** How long SIGTERM gets before survivors are SIGKILLed. Default 3000ms
   *  (async) / 250ms (sync, shutdown). */
  graceMs?: number
  /** Liveness poll interval during the async grace. Default 100ms. */
  pollMs?: number
  daemonPid?: number
  uid?: number
  now?: () => number
}

const PS_TIMEOUT_MS = 10_000
const PS_MAX_BUFFER = 64 * 1024 * 1024

function defaultKill(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** `ps -E` appends ` KEY=value` entries after the command line; a process
 *  whose environment is hidden shows none of the ones every login has. */
const VISIBLE_ENV_RE = /\s(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR)=/

function parseEnvLines(out: string): EnvRead {
  const read: EnvRead = { markers: new Map(), readable: new Set() }
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const marker = sessionMarkerFrom(m[2]!)
    if (marker) read.markers.set(pid, marker)
    if (marker || VISIBLE_ENV_RE.test(m[2]!)) read.readable.add(pid)
  }
  return read
}

function noteProcEnviron(read: EnvRead, pid: number, environ: string): void {
  read.readable.add(pid)
  const marker = sessionMarkerFrom(environ)
  if (marker) read.markers.set(pid, marker)
}

const emptyRead = (): EnvRead => ({ markers: new Map(), readable: new Set() })

export const defaultSessionSweepIo: SessionSweepIo = {
  listProcesses: () =>
    new Promise(resolve => {
      if (process.platform === "win32") return resolve([])
      execFile(
        "ps",
        psArgs(process.platform),
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER },
        (err, stdout) => resolve(err ? [] : parsePsTable(stdout, process.platform)),
      )
    }),
  async readMarkers(pids) {
    if (pids.length === 0 || process.platform === "win32") return emptyRead()
    if (process.platform === "linux") {
      const read = emptyRead()
      await Promise.all(
        pids.map(async pid => {
          try {
            noteProcEnviron(read, pid, await readFile(`/proc/${pid}/environ`, "utf8"))
          } catch {
            // exited, or not ours to read
          }
        }),
      )
      return read
    }
    return new Promise(resolve => {
      execFile(
        "ps",
        ["-E", "-ww", "-o", "pid=,command=", "-p", pids.join(",")],
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER },
        // `ps -p` exits 1 when some listed pid already exited; its stdout is
        // still the rows that exist.
        (_err, stdout) => resolve(parseEnvLines(String(stdout ?? ""))),
      )
    })
  },
  kill: defaultKill,
  isAlive: defaultIsAlive,
}

export const defaultSessionSweepIoSync: SessionSweepIoSync = {
  listProcesses() {
    if (process.platform === "win32") return []
    try {
      const out = execFileSync("ps", psArgs(process.platform), {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
        encoding: "utf8",
      })
      return parsePsTable(out, process.platform)
    } catch {
      return []
    }
  },
  readMarkers(pids) {
    const read = emptyRead()
    if (pids.length === 0 || process.platform === "win32") return read
    if (process.platform === "linux") {
      for (const pid of pids) {
        try {
          noteProcEnviron(read, pid, readFileSync(`/proc/${pid}/environ`, "utf8"))
        } catch {
          // exited, or not ours to read
        }
      }
      return read
    }
    let out = ""
    try {
      out = execFileSync("ps", ["-E", "-ww", "-o", "pid=,command=", "-p", pids.join(",")], {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
        encoding: "utf8",
      })
    } catch (err) {
      out = String((err as { stdout?: unknown }).stdout ?? "")
    }
    return parseEnvLines(out)
  },
  kill: defaultKill,
  isAlive: defaultIsAlive,
}

// ── drivers ─────────────────────────────────────────────────────────

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined
}

function describeProcs(pids: Iterable<number>, owner: ReadonlyMap<number, string>, byPid: ReadonlyMap<number, ProcRow>): SweptProcess[] {
  return [...pids].map(pid => ({
    pid,
    sessionId: owner.get(pid) ?? "",
    args: (byPid.get(pid)?.args ?? "").slice(0, 200),
  }))
}

/** Add to `owner` everything below a survivor that the first table missed. */
function adoptLateDescendants(
  owner: Map<number, string>,
  survivors: readonly number[],
  table: readonly ProcRow[],
  daemonPid: number,
): void {
  for (const pid of survivors) {
    const sessionId = owner.get(pid)
    if (sessionId === undefined) continue
    for (const kid of descendantsOf(pid, table)) {
      if (kid !== daemonPid && kid > 1 && !owner.has(kid)) owner.set(kid, sessionId)
    }
  }
}

/**
 * SIGTERM, wait up to `graceMs`, SIGKILL: every process left behind by the
 * ended `targets`. Never throws; resolves with what it signalled.
 */
export async function sweepSessionProcesses(
  targets: readonly SessionSweepTarget[],
  opts: SessionSweepOptions = {},
  io: SessionSweepIo = defaultSessionSweepIo,
): Promise<SessionSweepResult> {
  const empty: SessionSweepResult = { signalled: [], killed: [] }
  if (targets.length === 0 || process.platform === "win32") return empty
  const daemonPid = opts.daemonPid ?? process.pid
  const uid = opts.uid ?? currentUid()
  const now = opts.now ?? Date.now
  const graceMs = opts.graceMs ?? 3000
  const pollMs = opts.pollMs ?? 100
  try {
    const table = await io.listProcesses()
    if (table.length === 0) return empty
    const candidates = sweepEnvCandidates(table, daemonPid, uid)
    const first = await io.readMarkers(candidates)
    const second = await io.readMarkers(hiddenRootDescendants(table, candidates, first.readable, daemonPid, uid))
    const markers = mergeReads(first, second)
    const owner = selectSessionProcesses({ table, targets, markers, daemonPid, nowMs: now() })
    if (owner.size === 0) return empty
    const byPid = new Map(table.map(r => [r.pid, r]))
    const signalled = describeProcs(owner.keys(), owner, byPid)
    for (const pid of owner.keys()) io.kill(pid, "SIGTERM")

    const deadline = now() + graceMs
    let survivors = [...owner.keys()].filter(pid => io.isAlive(pid))
    while (survivors.length > 0 && now() < deadline) {
      await new Promise(r => setTimeout(r, pollMs))
      survivors = survivors.filter(pid => io.isAlive(pid))
    }
    if (survivors.length === 0) return { signalled, killed: [] }

    const fresh = await io.listProcesses()
    adoptLateDescendants(owner, survivors, fresh, daemonPid)
    for (const r of fresh) byPid.set(r.pid, r)
    const killed = [...owner.keys()].filter(pid => io.isAlive(pid) && io.kill(pid, "SIGKILL"))
    return { signalled, killed: describeProcs(killed, owner, byPid) }
  } catch {
    return empty
  }
}

/** Block the current thread for `ms` without an async timer. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The synchronous twin of {@link sweepSessionProcesses}, for shutdown and
 *  the process `exit` handler. Default grace 250ms. Never throws. */
export function sweepSessionProcessesSync(
  targets: readonly SessionSweepTarget[],
  opts: SessionSweepOptions = {},
  io: SessionSweepIoSync = defaultSessionSweepIoSync,
): SessionSweepResult {
  const empty: SessionSweepResult = { signalled: [], killed: [] }
  if (targets.length === 0 || process.platform === "win32") return empty
  const daemonPid = opts.daemonPid ?? process.pid
  const uid = opts.uid ?? currentUid()
  const now = opts.now ?? Date.now
  const graceMs = opts.graceMs ?? 250
  try {
    const table = io.listProcesses()
    if (table.length === 0) return empty
    const candidates = sweepEnvCandidates(table, daemonPid, uid)
    const first = io.readMarkers(candidates)
    const second = io.readMarkers(hiddenRootDescendants(table, candidates, first.readable, daemonPid, uid))
    const markers = mergeReads(first, second)
    const owner = selectSessionProcesses({ table, targets, markers, daemonPid, nowMs: now() })
    if (owner.size === 0) return empty
    const byPid = new Map(table.map(r => [r.pid, r]))
    const signalled = describeProcs(owner.keys(), owner, byPid)
    for (const pid of owner.keys()) io.kill(pid, "SIGTERM")
    if (graceMs > 0) sleepSync(graceMs)
    const survivors = [...owner.keys()].filter(pid => io.isAlive(pid))
    if (survivors.length === 0) return { signalled, killed: [] }
    const fresh = io.listProcesses()
    adoptLateDescendants(owner, survivors, fresh, daemonPid)
    for (const r of fresh) byPid.set(r.pid, r)
    const killed = [...owner.keys()].filter(pid => io.isAlive(pid) && io.kill(pid, "SIGKILL"))
    return { signalled, killed: describeProcs(killed, owner, byPid) }
  } catch {
    return empty
  }
}

/** One log line naming what a sweep took down, or undefined when nothing. */
export function formatSweepLog(result: SessionSweepResult): string | undefined {
  if (result.signalled.length === 0) return undefined
  const killed = new Set(result.killed.map(p => p.pid))
  const ids = [...new Set(result.signalled.map(p => p.sessionId))].join(", ")
  const list = result.signalled
    .map(p => `${p.pid}${killed.has(p.pid) ? " (SIGKILL)" : ""} ${p.args.slice(0, 80)}`)
    .join("; ")
  return (
    `[sessions] ${ids}: stopped ${result.signalled.length} leftover process(es), ` +
    `${result.killed.length} needed SIGKILL: ${list}`
  )
}

/** How long the ended-session sweep waits for an agent session's own
 *  `close()` (protocol shutdown + harness tree-kill, 3 s grace) before it
 *  looks for leftovers anyway. */
const SWEEP_CLOSE_WAIT_MS = 10_000

/** The slice of a registry runtime the sweeper reads. */
interface SweepRuntime {
  desc: { id: string; kind?: string; hostDetached?: boolean; endedAt?: string }
  child?: { pid?: number; exitCode: number | null; signalCode: unknown } | undefined
  pty?: { pid?: number } | undefined
}

export interface EndedSessionSweeperDeps<RT extends SweepRuntime> {
  /** A box session runs remotely: nothing of it lives on this host. */
  isBoxSession(rt: RT): boolean
  /** The registry's `killChildIfSpawned`. */
  killChild(rt: RT, signal: NodeJS.Signals): void
  /** Append a line to the session's output. */
  log(rt: RT, line: string): void
}

/**
 * The registry's glue around the sweep, kept out of `sessions.ts` (frozen).
 * `closing` wraps an agent session's `close()` promise, `killChild` replaces
 * the bare child kill on an end path, `killChildAndCollect` + `flushSync`
 * serve the shutdown. Every method is fire-and-forget and never throws.
 */
export function createEndedSessionSweeper<RT extends SweepRuntime>(deps: EndedSessionSweeperDeps<RT>) {
  const pending = new Set<string>()

  function targetFor(rt: RT): SessionSweepTarget | undefined {
    if (rt.desc.kind === "external" || rt.desc.hostDetached === true || deps.isBoxSession(rt)) return undefined
    const rootPids: number[] = []
    const c = rt.child
    if (c && typeof c.pid === "number" && c.pid > 0 && c.exitCode === null && c.signalCode === null) rootPids.push(c.pid)
    if (rt.pty && typeof rt.pty.pid === "number" && rt.pty.pid > 0) rootPids.push(rt.pty.pid)
    const endedAtMs = rt.desc.endedAt ? Date.parse(rt.desc.endedAt) : Number.NaN
    return { sessionId: rt.desc.id, endedAtMs: Number.isFinite(endedAtMs) ? endedAtMs : Date.now(), rootPids }
  }

  function sweep(rt: RT, after?: Promise<unknown>): void {
    const target = targetFor(rt)
    if (!target) return
    pending.add(rt.desc.id)
    void (async () => {
      if (after) {
        await Promise.race([
          after.catch(() => undefined),
          new Promise(r => setTimeout(r, SWEEP_CLOSE_WAIT_MS).unref?.()),
        ])
      }
      const line = formatSweepLog(await sweepSessionProcesses([target]))
      if (!line) return
      console.warn(line)
      deps.log(rt, line)
    })()
      .catch(() => undefined)
      .finally(() => pending.delete(rt.desc.id))
  }

  const syncTargets: SessionSweepTarget[] = []
  return {
    /** Wrap an agent session's `close()`: the sweep runs once it settles. */
    closing<P extends Promise<unknown>>(rt: RT, closing: P): P {
      sweep(rt, closing)
      return closing
    },
    /** Signal the direct child; sweep now unless a `closing` sweep is queued. */
    killChild(rt: RT, signal: NodeJS.Signals): void {
      const queued = pending.has(rt.desc.id)
      deps.killChild(rt, signal)
      if (!queued) sweep(rt)
    },
    /** Shutdown: signal the child and remember the row for `flushSync`. */
    killChildAndCollect(rt: RT, signal: NodeJS.Signals): void {
      const target = targetFor(rt)
      if (target) syncTargets.push(target)
      deps.killChild(rt, signal)
    },
    /** Shutdown: sweep what the collected rows left behind, synchronously
     *  (it can run from a Node `exit` handler). */
    flushSync(): void {
      try {
        const line = formatSweepLog(sweepSessionProcessesSync(syncTargets.splice(0)))
        if (line) console.warn(line)
      } catch {
        // best-effort, never block exiting
      }
    },
  }
}
