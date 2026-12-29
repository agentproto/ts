/**
 * Memory guard: keeps a small Linux host (a 4-8 GB cloud box) reachable when
 * many agents are started at once.
 *
 * Two independent, opt-in parts, both OFF by default:
 *
 *  1. Spawn admission (`admission`): a new agent start is DEFERRED (not
 *     refused for good) when available memory, minus what spawns already
 *     accepted are about to take (their reservation), is below the floor, or
 *     when the live-session cap is reached. Every accepted spawn reserves a
 *     share of memory until `reserveTtlMs` passes or it is released, so two
 *     spawns arriving in the same instant never both pass on the same reading.
 *
 *  2. Critical stop (`criticalStop`): a timer inside the daemon reads ONLY
 *     `/proc/meminfo` every few seconds. When available memory is below the
 *     critical level (or is projected to be within `projectSec`), it stops ONE
 *     working child session the resumable way (row and history kept), tells
 *     its supervisor why, and waits a cool-down before considering another.
 *     This deliberately relaxes "never touch a working session", hence opt-in.
 *
 * Swapless hosts: the decision uses MemAvailable only. The older command-guard
 * rule (swap >= 95% AND available <= 5%) can never fire without swap, and the
 * 5% line (about 400 MB of 8 GB) is too close to a freeze.
 */

import { readFileSync } from "node:fs"

export interface MeminfoReading {
  totalMb: number
  availableMb: number
  swapTotalMb: number
  swapFreeMb: number
}

/** Parse `/proc/meminfo` text. Returns undefined when MemTotal/MemAvailable are absent. */
export function parseMeminfo(text: string): MeminfoReading | undefined {
  const kb = (key: string): number | undefined => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, "m").exec(text)
    return m ? Number(m[1]) : undefined
  }
  const total = kb("MemTotal")
  const available = kb("MemAvailable")
  if (total === undefined || available === undefined) return undefined
  return {
    totalMb: total / 1024,
    availableMb: available / 1024,
    swapTotalMb: (kb("SwapTotal") ?? 0) / 1024,
    swapFreeMb: (kb("SwapFree") ?? 0) / 1024,
  }
}

/** The only host read of the guard. Linux only: other platforms return undefined (guard fails open). */
export type MeminfoReader = () => MeminfoReading | undefined

export const readProcMeminfo: MeminfoReader = () => {
  if (process.platform !== "linux") return undefined
  try {
    return parseMeminfo(readFileSync("/proc/meminfo", "utf8"))
  } catch {
    return undefined
  }
}

export interface MemoryGuardConfig {
  /** Defer new spawns on low memory / live-session cap. */
  admission: boolean
  /** Stop one working child at the critical stage. */
  criticalStop: boolean
  /** Spawn admission floor: available - reserved must stay above it. */
  floorMb: number
  /** Memory reserved per accepted spawn until it settles. */
  reservePerSpawnMb: number
  reserveTtlMs: number
  /** Live agent sessions allowed at once (0 = no cap). */
  maxLiveSessions: number
  /** Suggested wait handed back to a deferred caller. */
  retryAfterMs: number
  /** Critical stage: available memory at or below this. */
  criticalMb: number
  /** Critical stage also triggers when available would hit `criticalMb` within this many seconds at the current drain rate. */
  projectSec: number
  /** Watch tick. */
  intervalMs: number
  /** Minimum gap between two stops. */
  cooldownMs: number
}

export const MEMORY_GUARD_DEFAULTS: MemoryGuardConfig = {
  admission: false,
  criticalStop: false,
  floorMb: 1536,
  reservePerSpawnMb: 600,
  reserveTtlMs: 90_000,
  maxLiveSessions: 0,
  retryAfterMs: 15_000,
  criticalMb: 768,
  projectSec: 10,
  intervalMs: 3_000,
  cooldownMs: 20_000,
}

const truthy = (v: string | undefined): boolean => v !== undefined && /^(1|true|on|yes)$/i.test(v.trim())

/** Resolve the config from the environment (`AGENTPROTO_MEMORY_GUARD_*`). Everything is off unless asked. */
export function resolveMemoryGuardConfig(env: NodeJS.ProcessEnv = process.env): MemoryGuardConfig {
  const num = (key: string, dflt: number): number => {
    const raw = env[`AGENTPROTO_MEMORY_GUARD_${key}`]
    if (raw === undefined || raw.trim() === "") return dflt
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : dflt
  }
  const d = MEMORY_GUARD_DEFAULTS
  return {
    admission: truthy(env.AGENTPROTO_MEMORY_GUARD_ADMISSION),
    criticalStop: truthy(env.AGENTPROTO_MEMORY_GUARD_CRITICAL_STOP),
    floorMb: num("FLOOR_MB", d.floorMb),
    reservePerSpawnMb: num("RESERVE_MB", d.reservePerSpawnMb),
    reserveTtlMs: num("RESERVE_TTL_MS", d.reserveTtlMs),
    maxLiveSessions: Math.floor(num("MAX_LIVE", d.maxLiveSessions)),
    retryAfterMs: num("RETRY_AFTER_MS", d.retryAfterMs),
    criticalMb: num("CRITICAL_MB", d.criticalMb),
    projectSec: num("PROJECT_SEC", d.projectSec),
    intervalMs: Math.max(500, num("INTERVAL_MS", d.intervalMs)),
    cooldownMs: num("COOLDOWN_MS", d.cooldownMs),
  }
}

// ── spawn admission ─────────────────────────────────────────────────

export type CapacityVerdict =
  | { ok: true; release: () => void; reservedMb: number }
  | {
      ok: false
      code: "capacity_low_memory" | "capacity_live_sessions"
      message: string
      retryAfterMs: number
      availableMb: number
      reservedMb: number
      floorMb: number
      liveSessions: number
      maxLiveSessions: number
    }

export interface MemoryGuard {
  readonly config: MemoryGuardConfig
  /** Decide AND reserve in one synchronous step (no await between reading and reserving). */
  admit(liveSessions: number): CapacityVerdict
  /** Memory currently held by accepted-but-unsettled spawns. */
  reservedMb(): number
}

export function createMemoryGuard(opts: {
  config: MemoryGuardConfig
  read?: MeminfoReader
  now?: () => number
}): MemoryGuard {
  const { config } = opts
  const read = opts.read ?? readProcMeminfo
  const now = opts.now ?? Date.now
  const holds = new Map<number, { mb: number; expiresAt: number }>()
  let seq = 0
  const reservedMb = (): number => {
    const t = now()
    let sum = 0
    for (const [k, h] of holds) {
      if (h.expiresAt <= t) holds.delete(k)
      else sum += h.mb
    }
    return sum
  }
  return {
    config,
    reservedMb,
    admit(liveSessions) {
      const reserved = reservedMb()
      const reading = read()
      const cap = config.maxLiveSessions
      if (cap > 0 && liveSessions >= cap) {
        return {
          ok: false,
          code: "capacity_live_sessions",
          message:
            `agent_start deferred: ${liveSessions} live agent sessions, the host cap is ${cap}. ` +
            `Retry in about ${Math.ceil(config.retryAfterMs / 1000)} s or after one of them finishes.`,
          retryAfterMs: config.retryAfterMs,
          availableMb: reading ? Math.round(reading.availableMb) : -1,
          reservedMb: Math.round(reserved),
          floorMb: config.floorMb,
          liveSessions,
          maxLiveSessions: cap,
        }
      }
      // No reading (not Linux, or /proc unreadable): fail open, never block on a blind guess.
      if (reading && reading.availableMb - reserved < config.floorMb) {
        return {
          ok: false,
          code: "capacity_low_memory",
          message:
            `agent_start deferred: ${Math.round(reading.availableMb)} MB available, ` +
            `${Math.round(reserved)} MB already reserved for spawns in progress, ` +
            `the floor is ${config.floorMb} MB. Retry in about ${Math.ceil(config.retryAfterMs / 1000)} s.`,
          retryAfterMs: config.retryAfterMs,
          availableMb: Math.round(reading.availableMb),
          reservedMb: Math.round(reserved),
          floorMb: config.floorMb,
          liveSessions,
          maxLiveSessions: cap,
        }
      }
      const id = ++seq
      holds.set(id, { mb: config.reservePerSpawnMb, expiresAt: now() + config.reserveTtlMs })
      return { ok: true, reservedMb: config.reservePerSpawnMb, release: () => void holds.delete(id) }
    },
  }
}

/** Process-wide instance, armed by the daemon. Undefined = admission disabled. */
let installed: MemoryGuard | undefined
export function installMemoryGuard(guard: MemoryGuard | undefined): void {
  installed = guard
}
export function getMemoryGuard(): MemoryGuard | undefined {
  return installed
}

// ── critical stop ───────────────────────────────────────────────────

export interface StopCandidate {
  id: string
  label?: string
  parentSessionId?: string
  startedAt?: string
  pid?: number | null
  keepAlive?: boolean
}

/**
 * Stop candidates, best first. Only a CHILD (it has a live supervisor to tell),
 * never a session that itself has live children, never a keep-alive one.
 * Biggest process tree first (when sizes are known), else the newest start;
 * a missing or unparsable `startedAt` sorts last, ties break on id.
 */
export function rankStopVictims(
  live: readonly StopCandidate[],
  rssByPid: ReadonlyMap<number, number> = new Map(),
): StopCandidate[] {
  const liveIds = new Set(live.map(s => s.id))
  const parents = new Set(live.map(s => s.parentSessionId).filter((p): p is string => !!p))
  const eligible = live.filter(
    s => s.parentSessionId && liveIds.has(s.parentSessionId) && !parents.has(s.id) && s.keepAlive !== true,
  )
  const rss = (s: StopCandidate): number => (typeof s.pid === "number" ? rssByPid.get(s.pid) ?? 0 : 0)
  const started = (s: StopCandidate): number => {
    const t = Date.parse(s.startedAt ?? "")
    return Number.isFinite(t) ? t : -Infinity
  }
  return [...eligible].sort((a, b) => {
    if (rss(b) !== rss(a)) return rss(b) - rss(a)
    if (started(b) !== started(a)) return started(b) > started(a) ? 1 : -1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

export function chooseStopVictim(
  live: readonly StopCandidate[],
  rssByPid: ReadonlyMap<number, number> = new Map(),
): StopCandidate | undefined {
  return rankStopVictims(live, rssByPid)[0]
}

/** True when the reading is critical now, or will be within `projectSec` at the drain rate since `prev`. */
export function isCritical(
  cfg: Pick<MemoryGuardConfig, "criticalMb" | "projectSec">,
  cur: { availableMb: number; at: number },
  prev?: { availableMb: number; at: number },
): boolean {
  if (cur.availableMb <= cfg.criticalMb) return true
  if (!prev || cfg.projectSec <= 0 || cur.at <= prev.at) return false
  const drainMbPerSec = (prev.availableMb - cur.availableMb) / ((cur.at - prev.at) / 1000)
  if (drainMbPerSec <= 0) return false
  return cur.availableMb - drainMbPerSec * cfg.projectSec <= cfg.criticalMb
}

export interface CriticalWatchDeps {
  config: MemoryGuardConfig
  read?: MeminfoReader
  now?: () => number
  /** Live agent sessions (running agent-cli rows). */
  listLive: () => StopCandidate[]
  /** Optional sizes of session process trees by root pid (called only once critical). */
  rssByPid?: (pids: number[]) => Promise<Map<number, number>>
  /** Resumable stop; true when the row was stopped. */
  stop: (id: string) => boolean
  /** Tell the supervisor (parent) why. */
  notifySupervisor: (parentId: string, text: string) => void
  log?: (line: string) => void
}

export interface CriticalWatch {
  /** One reading and, if critical, at most one stop. Exposed for tests. */
  tick(): Promise<{ critical: boolean; stopped?: string }>
  start(): void
  stop(): void
}

export function createCriticalWatch(deps: CriticalWatchDeps): CriticalWatch {
  const { config } = deps
  const read = deps.read ?? readProcMeminfo
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  let prev: { availableMb: number; at: number } | undefined
  let lastStopAt = -Infinity
  let busy = false
  let timer: ReturnType<typeof setInterval> | undefined

  async function tick(): Promise<{ critical: boolean; stopped?: string }> {
    const reading = read()
    if (!reading) return { critical: false }
    const cur = { availableMb: reading.availableMb, at: now() }
    const critical = isCritical(config, cur, prev)
    prev = cur
    if (!critical) return { critical: false }
    if (cur.at - lastStopAt < config.cooldownMs) return { critical: true }
    const live = deps.listLive()
    let sizes = new Map<number, number>()
    if (deps.rssByPid) {
      const pids = live.map(s => s.pid).filter((p): p is number => typeof p === "number")
      try {
        sizes = await deps.rssByPid(pids)
      } catch {
        // Under pressure the size probe can fail; fall back to newest-first.
      }
    }
    const ranked = rankStopVictims(live, sizes)
    if (ranked.length === 0) {
      log(`[memory-guard] critical (${Math.round(cur.availableMb)} MB available) but no child session is eligible to stop`)
      return { critical: true }
    }
    // Walk the ranking: a row the registry refuses (it just ended, say) must not block the next one.
    const victim = ranked.find(c => deps.stop(c.id))
    if (!victim) return { critical: true }
    lastStopAt = now()
    const who = victim.label ? `${victim.label} (session ${victim.id})` : `session ${victim.id}`
    const text =
      `[child-stopped-memory] ${who} was stopped because free memory was critical: ` +
      `${Math.round(cur.availableMb)} MB available, critical level ${config.criticalMb} MB. ` +
      `Its history is kept. Re-prompt it to resume it in place once memory is back ` +
      `(do not start many agents at once; ${live.length - 1} sessions are still live).`
    if (victim.parentSessionId) deps.notifySupervisor(victim.parentSessionId, text)
    log(`[memory-guard] stopped ${victim.id}: ${Math.round(cur.availableMb)} MB available`)
    return { critical: true, stopped: victim.id }
  }

  return {
    tick,
    start() {
      if (timer) return
      timer = setInterval(() => {
        if (busy) return
        busy = true
        void tick()
          .catch(err => log(`[memory-guard] tick failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => {
            busy = false
          })
      }, config.intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
