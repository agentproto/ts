/**
 * Daemon wiring of the macOS denial watcher. macOS only: anywhere else this
 * does nothing at all. Read-only: it reads the system log as the daemon's own
 * user and asks for no right. Off with `AGENTPROTO_OS_DENIALS=off`.
 *
 *  - ONE `log stream` child with a predicate that keeps only the privacy
 *    daemon's request lines (the filtering happens in the system log);
 *  - at start, a `log show --last 5m` pass over the same lines, so a denial
 *    during a short restart is not lost (a repeat is recognised by its msgID);
 *  - a stream that dies is started again, later each time;
 *  - the daemon log gets one digest line a day, and one warning when sessions
 *    run but the stream has been silent for a day (the format may have changed).
 */

import { execFile, spawn, type ChildProcess } from "node:child_process"

import { createSessionMessage, type SessionMessage } from "../../messaging/session-message.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import { denialMessageText } from "./message.js"
import { createTccAssembler, readLogLine, type OsDenial } from "./parse.js"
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

export interface StartOptions {
  registry: OsDenialsRegistry
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  log?: (line: string) => void
  /** What else to do with a candidate (a later step adds the owner's card here). The session is always told. */
  onCandidate?: (c: DenialCandidate) => boolean | void | Promise<boolean | void>
}

export function startOsDenials(opts: StartOptions): () => void {
  if ((opts.platform ?? process.platform) !== "darwin" || !osDenialsEnabled(opts.env)) return () => {}
  const log = opts.log ?? ((line: string) => console.log(line))
  const { registry } = opts
  let disposed = false
  let child: ChildProcess | undefined
  let restartTimer: NodeJS.Timeout | undefined
  let restarts = 0
  let lastLineAt = Date.now()
  const seen = new Set<string>()

  const watcher = createDenialWatcher({
    livePids: () => new Map(registry.list().filter(s => (s.status === "running" || s.status === "starting") && typeof s.pid === "number").map(s => [s.pid as number, s.id])),
    isKnownSession: id => registry.get(id) !== undefined,
    readTail: (id, n) => registry.readOutputTail(id, n),
    liveSessionIds: () => registry.list().filter(s => s.status === "running" || s.status === "starting").map(s => s.id),
    agentName: id => registry.get(id)?.label,
    onCandidate: c => {
      void (async () => {
        let ownerAsked = false
        try {
          ownerAsked = (await opts.onCandidate?.(c)) === true
        } catch (err) {
          log(`[os-denials] owner notice failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        const msg = createSessionMessage({ to: c.sessionId, from: { relation: "system" }, text: denialMessageText(c, ownerAsked), kind: "notice", urgency: "next-turn" })
        await registry.sendMessage(msg, { source: "os-denials", origin: "os-denials" }).catch(() => {})
      })()
    },
  })

  const assembler = createTccAssembler()
  const feedLine = (line: string): void => {
    const row = readLogLine(line)
    if (!row) return
    lastLineAt = Date.now()
    const d: OsDenial | undefined = assembler.feed(row.message, row.at)
    if (!d) return
    const key = `${d.msgId}@${d.at}`
    if (seen.has(key)) return
    seen.add(key)
    if (seen.size > 2000) seen.delete(seen.values().next().value as string)
    void watcher.handle(d).catch(() => {})
  }

  const lineSplitter = (): ((chunk: string) => void) => {
    let rest = ""
    return chunk => {
      rest += chunk
      let nl = rest.indexOf("\n")
      while (nl >= 0) {
        feedLine(rest.slice(0, nl))
        rest = rest.slice(nl + 1)
        nl = rest.indexOf("\n")
      }
      if (rest.length > 64_000) rest = ""
    }
  }

  const startStream = (): void => {
    if (disposed) return
    const proc = spawn(LOG_BIN, ["stream", "--style", "ndjson", "--predicate", OS_DENIALS_PREDICATE], { stdio: ["ignore", "pipe", "ignore"] })
    child = proc
    const split = lineSplitter()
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
  execFile(LOG_BIN, ["show", "--last", "5m", "--style", "ndjson", "--predicate", OS_DENIALS_PREDICATE], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => {
    if (disposed || err) return
    for (const line of stdout.split("\n")) feedLine(line)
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
  }
}
