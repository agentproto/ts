/**
 * From a real macOS denial to "this agent is blocked by the system".
 *
 * A denial becomes a candidate only when ALL of these hold (otherwise it is
 * counted for the daily digest and nobody is interrupted):
 *   1. it is a real access, refused, of a service that can block work, by a
 *      program that is not an updater or a system background job (`triage.ts`);
 *   2. its program belongs to a live agent session (`attribute.ts`);
 *   3. that session shows a NEW tool result saying "not permitted" within
 *      `windowMs` of the denial (the system log gives the program, never the
 *      file: the failing tool is what proves the work was blocked);
 *   4. the same (session, service, program path) has not been raised in the last
 *      `cooldownMs`. A program with no readable path is never held back.
 *
 * What a candidate produces is the caller's business (`onCandidate`).
 */

import { attributeToSession, type AttributeDeps } from "./attribute.js"
import { denialMemory, type DenialMemory } from "./memory.js"
import { createDenialDigest, type DenialDigest } from "./digest.js"
import type { OsDenial } from "./parse.js"
import { BLOCKED_TOOL_RE, granteeKeyOfDenial, granteeOfDenial, programOfDenial, sourceKeyOfDenial, triageDenial, type ServiceInfo } from "./triage.js"

export interface DenialCandidate {
  sessionId: string
  /** Display name of the session's agent, when the registry has one. */
  agent?: string
  service: string
  serviceInfo: ServiceInfo
  /** File name of the program that was refused (never a directory). */
  program: string
  /** File name of the program macOS holds responsible, when it is another one: the one that would need the right. */
  grantee?: string
  /** Fingerprint of that program's full path: never printed. */
  granteeKey?: string
  /** Fingerprint of the full paths behind this denial; absent when unreadable (then nothing was held back). */
  sourceKey?: string
  /** How many refusals of the same kind were folded into this one while it was checked. */
  count: number
  at: number
}

export interface WatcherDeps extends AttributeDeps {
  /** Last lines of a session's output (the registry's `readOutputTail`). */
  readTail: (sessionId: string, lastN: number) => string[]
  /** Shown to a person. */
  agentName?: (sessionId: string) => string | undefined
  onCandidate: (c: DenialCandidate) => void
  /** Run `fn` after `ms`. Tests pass a manual clock. */
  after?: (ms: number, fn: () => void) => { cancel: () => void }
  windowMs?: number
  cooldownMs?: number
  maxInFlight?: number
  digest?: DenialDigest
  /** What survives a restart. Default: the daemon's file. */
  memory?: DenialMemory
}

const TAIL_LINES = 60
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g

const failureLines = (lines: readonly string[]): string[] => lines.map(l => l.replace(ANSI_RE, "")).filter(l => BLOCKED_TOOL_RE.test(l))

/** How many times each failing line appears: a repeat of an identical failure counts as new. */
const countLines = (lines: readonly string[]): Map<string, number> => {
  const m = new Map<string, number>()
  for (const l of failureLines(lines)) m.set(l, (m.get(l) ?? 0) + 1)
  return m
}
const hasMore = (now: ReadonlyMap<string, number>, before: ReadonlyMap<string, number>): boolean => {
  for (const [l, n] of now) if (n > (before.get(l) ?? 0)) return true
  return false
}
export interface DenialWatcher {
  handle(d: OsDenial): Promise<void>
  digest: DenialDigest
  /** The key the memory uses for a candidate. */
  keyOf(c: Pick<DenialCandidate, "sessionId" | "service" | "program" | "sourceKey">): string
  inFlight(): number
  dispose(): void
}

export function createDenialWatcher(deps: WatcherDeps): DenialWatcher {
  const after = deps.after ?? ((ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); return { cancel: () => clearTimeout(t) } })
  const windowMs = deps.windowMs ?? 10_000
  const cooldownMs = deps.cooldownMs ?? 24 * 3600_000
  const maxInFlight = deps.maxInFlight ?? 16
  const digest = deps.digest ?? createDenialDigest()
  const memory = deps.memory ?? denialMemory()
  const checking = new Map<string, { extra: number }>()
  const timers = new Set<{ cancel: () => void }>()
  let disposed = false
  const keyOf: DenialWatcher["keyOf"] = c => memory.keyOf(c.sessionId, c.service, `${c.program}\0${c.sourceKey ?? ""}`)

  const handle = async (d: OsDenial): Promise<void> => {
    if (disposed) return
    const verdict = triageDenial(d)
    if (verdict.kind === "digest") { digest.count(verdict.reason); return }
    // Before anything is awaited: the failing result may already be on its way, and attribution takes a while.
    // Every live session is read (in memory, a few dozen lines each), the one it turns out to be is used below.
    const baselines = new Map<string, Map<string, number>>()
    for (const id of deps.liveSessionIds?.() ?? []) baselines.set(id, countLines(deps.readTail(id, TAIL_LINES)))
    const sessionId = await attributeToSession(d.accessing?.pid, deps)
    if (sessionId === undefined) { digest.count("no-session"); return }
    const program = programOfDenial(d)
    const agent = deps.agentName?.(sessionId)
    const grantee = granteeOfDenial(d)
    const sourceKey = sourceKeyOfDenial(d)
    const known = keyOf({ sessionId, service: d.service, program, ...(sourceKey ? { sourceKey } : {}) })
    if (sourceKey !== undefined) {
      if (memory.isMuted(known)) { digest.count("muted"); return }
      if (memory.raisedWithin(known, cooldownMs)) { digest.count("already-raised"); return }
    }
    // With no path, two denials cannot be told to be one program: each is checked on its own.
    const key = sourceKey === undefined ? `${known} ${d.msgId}` : known
    const open = checking.get(key)
    if (open) { open.extra += 1; return }
    if (checking.size >= maxInFlight) { digest.count("too-many-checks"); return }
    const state = { extra: 0 }
    checking.set(key, state)
    const before = baselines.get(sessionId) ?? countLines(deps.readTail(sessionId, TAIL_LINES))
    const seenNew = (): boolean => hasMore(countLines(deps.readTail(sessionId, TAIL_LINES)), before)
    const finish = (ok: boolean): void => {
      checking.delete(key)
      if (disposed) return
      if (!ok) { digest.count("no-tool-error"); return }
      if (sourceKey !== undefined) memory.markRaised(known)
      deps.onCandidate({
        sessionId,
        ...(agent ? { agent } : {}),
        service: d.service,
        serviceInfo: verdict.service,
        program,
        ...(grantee !== program ? { grantee } : {}),
        ...(sourceKey ? { sourceKey } : {}),
        granteeKey: granteeKeyOfDenial(d),
        count: 1 + state.extra,
        at: d.at,
      })
    }
    // The failing result arrives after the denial: look again a little later, once, then at the end of the window.
    const steps = [1_500, windowMs]
    const step = (i: number): void => {
      const t = after(steps[i]! - (i === 0 ? 0 : steps[i - 1]!), () => {
        timers.delete(t)
        if (seenNew()) finish(true)
        else if (i + 1 < steps.length) step(i + 1)
        else finish(false)
      })
      timers.add(t)
    }
    if (seenNew()) finish(true)
    else step(0)
  }

  return {
    handle,
    digest,
    keyOf,
    inFlight: () => checking.size,
    dispose() {
      disposed = true
      for (const t of timers) t.cancel()
      timers.clear()
      checking.clear()
    },
  }
}
