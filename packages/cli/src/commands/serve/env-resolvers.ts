/**
 * Env-over-config resolvers for the daemon's sweep and reap intervals, used
 * by `agentproto serve` when it builds the gateway. Moved verbatim out of
 * `../serve.ts`.
 */
import { DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS } from "@agentproto/runtime"

/**
 * Resolve the effective idle-reaper threshold (PR-6): `AGENTPROTO_IDLE_REAP_AFTER_MS`
 * env > the `daemon.idleReapAfterMs` config field > off. Returns a positive ms
 * value to arm the reaper, or 0 to leave it off (the default). A malformed /
 * non-positive value at either layer reads as off rather than throwing — the
 * reaper is opt-in, so "couldn't parse it" defaults to the safe, disabled path.
 */
export function resolveIdleReapAfterMs(configured: number | undefined): number {
  const raw = process.env.AGENTPROTO_IDLE_REAP_AFTER_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    return 0
  }
  return typeof configured === "number" && configured > 0 ? configured : 0
}

/**
 * Resolve the effective sandbox idle-reap threshold:
 * `AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS` env > the
 * `daemon.sandboxIdleReapAfterMs` config field > {@link DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS}
 * (15 min). Unlike `resolveIdleReapAfterMs` this is DEFAULT ON, so only an
 * explicit `0` / negative at a layer turns it off; a malformed value is ignored
 * and the next layer decides (a typo must not silently keep boxes alive).
 */
export function resolveSandboxIdleReapAfterMs(configured: number | undefined): number {
  const raw = process.env.AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return Math.max(parsed, 0)
  }
  if (typeof configured === "number" && Number.isFinite(configured)) return Math.max(configured, 0)
  return DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS
}

/**
 * Resolve the effective crash-detect sweep interval (crash-detect PR-1):
 * `AGENTPROTO_CRASH_DETECT_INTERVAL_MS` env > the `daemon.crashDetectIntervalMs`
 * config field > `undefined` (letting `createGateway` apply its own DEFAULT-ON
 * fallback). Unlike `resolveIdleReapAfterMs`, an unset/malformed value here does
 * NOT mean "off" — it means "let the gateway pick its default", since detection
 * is non-destructive observability and opt-in-to-DISABLE, not opt-in-to-enable.
 * An explicit non-positive value at either layer DOES disable it.
 */
export function resolveCrashDetectIntervalMs(configured: number | undefined): number | undefined {
  const raw = process.env.AGENTPROTO_CRASH_DETECT_INTERVAL_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed > 0 ? parsed : 0
    return undefined
  }
  return configured
}

/**
 * Resolve the effective turn-liveness watchdog threshold (turn-liveness-
 * watchdog chantier): `AGENTPROTO_TURN_STALL_AFTER_MS` env > the
 * `daemon.turnStallAfterMs` config field > `undefined` (letting
 * `createGateway` apply its own DEFAULT-ON fallback). Same shape as
 * `resolveCrashDetectIntervalMs`: an unset/malformed value does NOT mean
 * "off" — detection is non-destructive observability, opt-in-to-DISABLE
 * rather than opt-in-to-enable. An explicit non-positive value at either
 * layer DOES disable it.
 */
export function resolveTurnStallAfterMs(configured: number | undefined): number | undefined {
  const raw = process.env.AGENTPROTO_TURN_STALL_AFTER_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed > 0 ? parsed : 0
    return undefined
  }
  return configured
}

/** `{ [key]: n }` from a non-negative-integer env var (0 disables), else `{}`. */
export function envMs<K extends string>(name: string, key: K): { [P in K]?: number } {
  const raw = process.env[name]
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw)
  return Number.isInteger(n) && n >= 0 ? ({ [key]: n } as { [P in K]?: number }) : {}
}

/**
 * Resolve the effective restart-sweep interval (restart-scheduler PR-2):
 * `AGENTPROTO_RESTART_SWEEP_INTERVAL_MS` env > the
 * `daemon.restartSweepIntervalMs` config field > off. Returns a positive ms
 * value to arm the sweep, or 0 to leave it off (the default) — same
 * off-by-default shape as `resolveIdleReapAfterMs` (unlike
 * `resolveCrashDetectIntervalMs`, which is default-ON).
 */
export function resolveRestartSweepIntervalMs(configured: number | undefined): number {
  const raw = process.env.AGENTPROTO_RESTART_SWEEP_INTERVAL_MS
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
    return 0
  }
  return typeof configured === "number" && configured > 0 ? configured : 0
}
