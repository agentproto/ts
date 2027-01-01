/**
 * Daemon wiring of the macOS denial watcher. macOS only: anywhere else this
 * does nothing at all. Read-only: it reads the system log as the daemon's own
 * user and asks for no right. Off with `AGENTPROTO_OS_DENIALS=off`.
 *
 *  - ONE `log stream` child with a predicate that keeps only the privacy
 *    daemon's request lines (the filtering happens in the system log);
 *  - at start, a `log show --last 5m` pass over the same lines, counted in the
 *    daily digest only: an old denial can no longer be matched with a tool
 *    result, so it never raises a notice (the live stream does);
 *  - a stream that dies is started again, later each time (the delay starts over
 *    once lines flow again);
 *  - the daemon log gets one digest line a day, and one warning when sessions
 *    run but the stream has been silent for a day (the format may have changed).
 */

import { execFile, spawn } from "node:child_process"
import type { Readable } from "node:stream"

import { agentIdentityOf } from "../../agent-identity.js"

import { createSessionMessage, type SessionMessage } from "../../messaging/session-message.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import { createOwnerCard, type OwnerCardDeps, type OwnerAsk } from "./card.js"
import { denialMemory } from "./memory.js"
import { denialMessageText } from "./message.js"
import { createTccAssembler, readLogLine, type OsDenial } from "./parse.js"
import { openSettingsPane } from "./settings-pane.js"
import { createDenialWatcher, type DenialCandidate } from "./watcher.js"

const LOG_BIN = "/usr/bin/log"
export const OS_DENIALS_PREDICATE = 'process == "tccd" AND eventMessage BEGINSWITH "AUTHREQ_"'
const DAY_MS = 24 * 3600_000

export interface OsDenialsRegistry {
  list(): SessionDescriptor[]
  get(id: string): SessionDescriptor | undefined
  readOutputTail(id: string, lastN: number): string[]
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

/** `AGENTPROTO_OS_DENIALS` off|0|false|no turns it off; anything else (or nothing) leaves it on. */
export const osDenialsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(off|0|false|no)$/i.test((env.AGENTPROTO_OS_DENIALS ?? "").trim())

/** The minimal child the reader needs: tests pass a fake. */
export interface LogChild {
  stdout: Readable | null
  kill(): unknown
  on(event: "error", fn: (err: Error) => void): unknown
  on(event: "close", fn: () => void): unknown
}

/** Cuts a stream of text into lines; a line that never ends is dropped past 64 000 characters. */
export function createLineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let rest = ""
  return chunk => {
    rest += chunk
    let nl = rest.indexOf("\n")
    while (nl >= 0) {
      onLine(rest.slice(0, nl))
      rest = rest.slice(nl + 1)
      nl = rest.indexOf("\n")
    }
    if (rest.length > 64_000) rest = ""
  }
}

export interface StartOptions {
  /** Start the `log stream` child. Default: the system's. */
  spawnStream?: () => LogChild
  /** Read the last minutes of the log. Default: the system's. */
  readRecent?: (done: (stdout: string | undefined) => void) => void

  registry: OsDenialsRegistry
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  log?: (line: string) => void
  memory?: import("./memory.js").DenialMemory
  /** Where the owner's card is opened and answered. Absent: nobody but the agent is told. */
  approvals?: OwnerCardDeps["approvals"]
  sessionEvents?: OwnerCardDeps["sessionEvents"]
  /** Default: `/usr/bin/open` on the pane's URL. */
  openSettings?: OwnerCardDeps["openSettings"]
  /** What else to do with a candidate. The session is always told. */
  onCandidate?: (c: DenialCandidate) => boolean | void | Promise<boolean | void>
}

const defaultSpawnStream = (): LogChild => spawn(LOG_BIN, ["stream", "--style", "ndjson", "--predicate", OS_DENIALS_PREDICATE], { stdio: ["ignore", "pipe", "ignore"] })
const defaultReadRecent = (done: (stdout: string | undefined) => void): void => {
  execFile(LOG_BIN, ["show", "--last", "5m", "--style", "ndjson", "--predicate", OS_DENIALS_PREDICATE], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => done(err ? undefined : stdout))
}

export function startOsDenials(opts: StartOptions): () => void {
  if ((opts.platform ?? process.platform) !== "darwin" || !osDenialsEnabled(opts.env)) return () => {}
  const log = opts.log ?? ((line: string) => console.log(line))
  const { registry } = opts
  let disposed = false
  let child: LogChild | undefined
  let restartTimer: NodeJS.Timeout | undefined
  let restarts = 0
  let lastLineAt = Date.now()
  const seen = new Set<string>()
  const memory = opts.memory ?? denialMemory()
  const card =
    opts.approvals && opts.sessionEvents
      ? createOwnerCard({ approvals: opts.approvals, sessionEvents: opts.sessionEvents, registry, memory, openSettings: opts.openSettings ?? openSettingsPane, log })
      : undefined

  const watcher = createDenialWatcher({
    livePids: () => new Map(registry.list().filter(s => (s.status === "running" || s.status === "starting") && typeof s.pid === "number").map(s => [s.pid as number, s.id])),
    isKnownSession: id => registry.get(id) !== undefined,
    readTail: (id, n) => registry.readOutputTail(id, n),
    liveSessionIds: () => registry.list().filter(s => s.status === "running" || s.status === "starting").map(s => s.id),
    agentName: id => registry.get(id)?.label,
    agentIdentity: id => agentIdentityOf(registry.get(id)),
    memory,
    onCandidate: c => {
      void (async () => {
        let owner: OwnerAsk = "none"
        try {
          if ((await opts.onCandidate?.(c)) === true) owner = "asked"
          if (card) owner = await card.request(c)
        } catch (err) {
          log(`[os-denials] owner notice failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        const msg = createSessionMessage({ to: c.sessionId, from: { relation: "system" }, text: denialMessageText(c, owner), kind: "notice", urgency: "next-turn" })
        await registry.sendMessage(msg, { source: "os-denials", origin: "os-denials" }).catch(() => {})
      })()
    },
  })

  const assembler = createTccAssembler()
  const feedLine = (line: string, replay = false): void => {
    const row = readLogLine(line)
    if (!row) return
    lastLineAt = Date.now()
    if (!replay) restarts = 0
    const d: OsDenial | undefined = assembler.feed(row.message, row.at)
    if (!d) return
    const key = `${d.msgId}@${d.at}`
    if (seen.has(key)) return
    seen.add(key)
    if (seen.size > 2000) seen.delete(seen.values().next().value as string)
    if (replay) { watcher.digest.count("replayed"); return }
    void watcher.handle(d).catch(() => {})
  }

  const startStream = (): void => {
    if (disposed) return
    const proc = (opts.spawnStream ?? defaultSpawnStream)()
    child = proc
    const split = createLineSplitter(l => feedLine(l))
    proc.stdout?.setEncoding("utf8")
    proc.stdout?.on("data", split)
    proc.on("error", err => log(`[os-denials] cannot read the system log: ${err.message}`))
    proc.on("close", () => {
      if (disposed || child !== proc) return
      child = undefined
      restarts += 1
      const wait = Math.min(30_000 * restarts, 300_000)
      restartTimer = setTimeout(startStream, wait)
      restartTimer.unref?.()
    })
  }

  startStream()
  // Catch-up: the last minutes before this start, through the same assembler.
  ;(opts.readRecent ?? defaultReadRecent)(stdout => {
    if (disposed || stdout === undefined) return
    for (const line of stdout.split("\n")) feedLine(line, true)
  })

  const dayTimer = setInterval(() => {
    const flushed = watcher.digest.flush()
    if (flushed) log(`[os-denials] last 24h, not raised: ${flushed.total} (${Object.entries(flushed.byReason).map(([k, v]) => `${k}=${v}`).join(", ")})`)
    const live = registry.list().some(s => s.status === "running")
    if (live && Date.now() - lastLineAt > DAY_MS) log("[os-denials] the system log reader has been silent for 24h while sessions run: its format may have changed")
  }, DAY_MS)
  dayTimer.unref?.()

  log("[os-denials] armed (read-only; AGENTPROTO_OS_DENIALS=off to disable)")
  return () => {
    disposed = true
    clearInterval(dayTimer)
    if (restartTimer) clearTimeout(restartTimer)
    child?.kill()
    watcher.dispose()
    card?.dispose()
  }
}
