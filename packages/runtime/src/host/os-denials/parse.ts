/**
 * Reads the macOS privacy daemon's (`tccd`) own log lines and assembles the
 * ones that matter: a REAL access that was DENIED.
 *
 * One access request is logged as four lines that share a `msgID`:
 *
 *   AUTHREQ_CTX          service, and whether it is only a pre-flight check
 *   AUTHREQ_ATTRIBUTION  the "responsible" program and the requesting one
 *   AUTHREQ_SUBJECT      the program the decision is about
 *   AUTHREQ_RESULT       authValue (0 = denied, 2 = allowed), authReason
 *
 * The format is Apple's, undocumented and may change: this module stays pure
 * (strings in, a record out) and is tested on lines shaped like the real ones.
 * A line it cannot read is dropped, never guessed. Nothing here reads a file
 * or a process: the log text is the only input.
 */

/** A program as the privacy daemon names it. Every field is untrusted text. */
export interface TccProgram {
  identifier: string
  pid: number
  path?: string
}

/** One real (not pre-flight) access the system refused. */
export interface OsDenial {
  msgId: string
  /** `kTCCService...`, as logged. */
  service: string
  /** The program macOS holds responsible: the one that would need the right. */
  responsible?: TccProgram
  /** The program that made the access: the one to find the agent from (a child of the responsible one). */
  accessing?: TccProgram
  /** The system service that asked the privacy daemon on its behalf (often the sandbox daemon). */
  requesting?: TccProgram
  /** The program the decision was recorded for. */
  subject?: string
  authReason?: number
  /** Epoch ms of the RESULT line. */
  at: number
}

const CTX_RE = /^AUTHREQ_CTX: msgID=(\S+?), .*?service=(kTCCService\w+), preflight=(yes|no)\b/
const ATTR_RE = /^AUTHREQ_ATTRIBUTION: msgID=(\S+?), attribution=\{(.*)\},?$/
const SUBJECT_RE = /^AUTHREQ_SUBJECT: msgID=(\S+?), subject=(.*?),?$/
const RESULT_RE = /^AUTHREQ_RESULT: msgID=(\S+?), authValue=(\d+), authReason=(\d+)/

const PROC_RE = (role: string): RegExp =>
  new RegExp(`${role}=\\{TCCDProcess: identifier=(.*?), pid=(\\d+), auid=\\d+, euid=\\d+(?:, responsible_path=(.*?))?(?:, binary_path=(.*?))?\\}`)

function programOf(attribution: string, role: "responsible" | "accessing" | "requesting"): TccProgram | undefined {
  const m = PROC_RE(role).exec(attribution)
  if (!m) return undefined
  const path = m[4] ?? m[3]
  return { identifier: m[1]!, pid: Number(m[2]), ...(path ? { path } : {}) }
}

interface Pending {
  service?: string
  preflight?: boolean
  responsible?: TccProgram
  accessing?: TccProgram
  requesting?: TccProgram
  subject?: string
  seenAt: number
}

export interface TccAssembler {
  /** Feed one `eventMessage`; returns a denial when it completes a real one. */
  feed(message: string, at: number): OsDenial | undefined
  /** Requests waiting for their RESULT line: for tests. */
  size(): number
}

/**
 * Assembles lines by `msgID`. At most `maxPending` requests are held and one
 * unfinished for longer than `ttlMs` is dropped, so a stream that loses lines
 * cannot grow this without bound. Only `authValue=0` with `preflight=no` comes
 * out: allowed accesses and pre-flight checks never do.
 */
export function createTccAssembler(opts: { maxPending?: number; ttlMs?: number } = {}): TccAssembler {
  const maxPending = opts.maxPending ?? 512
  const ttlMs = opts.ttlMs ?? 15_000
  const pending = new Map<string, Pending>()
  const slot = (id: string, at: number): Pending => {
    let p = pending.get(id)
    if (!p) {
      // Unfinished requests older than ttlMs are dropped; if it is still full, the oldest go (insertion order).
      for (const [k, v] of pending) if (at - v.seenAt > ttlMs) pending.delete(k)
      while (pending.size >= maxPending) pending.delete(pending.keys().next().value as string)
      p = { seenAt: at }
      pending.set(id, p)
    }
    return p
  }
  return {
    size: () => pending.size,
    feed(message, at) {
      if (!message.startsWith("AUTHREQ_")) return undefined
      let m = CTX_RE.exec(message)
      if (m) {
        const p = slot(m[1]!, at)
        p.service = m[2]!
        p.preflight = m[3] === "yes"
        return undefined
      }
      m = ATTR_RE.exec(message)
      if (m) {
        const p = slot(m[1]!, at)
        const responsible = programOf(m[2]!, "responsible")
        const accessing = programOf(m[2]!, "accessing")
        const requesting = programOf(m[2]!, "requesting")
        if (responsible) p.responsible = responsible
        if (accessing) p.accessing = accessing
        if (requesting) p.requesting = requesting
        return undefined
      }
      m = SUBJECT_RE.exec(message)
      if (m) {
        slot(m[1]!, at).subject = m[2]!
        return undefined
      }
      m = RESULT_RE.exec(message)
      if (!m) return undefined
      const p = pending.get(m[1]!)
      pending.delete(m[1]!)
      if (!p || p.service === undefined || p.preflight !== false) return undefined
      if (Number(m[2]) !== 0) return undefined
      return {
        msgId: m[1]!,
        service: p.service,
        ...(p.responsible ? { responsible: p.responsible } : {}),
        ...(p.accessing ? { accessing: p.accessing } : {}),
        ...(p.requesting ? { requesting: p.requesting } : {}),
        ...(p.subject !== undefined ? { subject: p.subject } : {}),
        authReason: Number(m[3]),
        at,
      }
    },
  }
}

/** The `eventMessage` and time of one `log ... --style ndjson` line, or undefined. */
export function readLogLine(line: string): { message: string; at: number } | undefined {
  if (line.length === 0 || line.length > 20_000 || line.charCodeAt(0) !== 123) return undefined
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof row !== "object" || row === null) return undefined
  const { eventMessage, timestamp } = row as { eventMessage?: unknown; timestamp?: unknown }
  if (typeof eventMessage !== "string") return undefined
  // "2026-12-30 14:32:58.745524+0100" -> an ISO string Date can read.
  const iso = typeof timestamp === "string" ? timestamp.replace(" ", "T").replace(/([+-]\d\d)(\d\d)$/, "$1:$2") : ""
  const at = Date.parse(iso)
  return { message: eventMessage, at: Number.isFinite(at) ? at : Date.now() }
}
