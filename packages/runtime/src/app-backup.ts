/**
 * AIP-53 app-data backup hook — the daemon's half of "back up before you
 * delete". An operator declares, in `apps.backup`, a COMMAND to run, how
 * often to run it (`frequency`) and how old a successful run may get before
 * it counts as stale (`maxAge`). The daemon:
 *
 * 1. runs the command on that cadence, handing it the data roots in the
 *    environment (`AGENTPROTO_APP_DATA_DIR`, `AGENTPROTO_APP_STATE_DIR`,
 *    `AGENTPROTO_DIR`) so the operator's tool never has to hard-code this
 *    machine's layout;
 * 2. records the time of the last SUCCESSFUL run, persisted next to the
 *    daemon's own state so a restart does not forget it;
 * 3. reports `appBackup.stale` in `daemon_health` (and `GET /health`) —
 *    computed against `maxAge`, never stored.
 *
 * The runtime picks NEITHER the tool NOR the destination: the command is the
 * operator's, and the daemon only owns the hook and the freshness state.
 *
 * ## The purge extension point (A6)
 *
 * A6's destructive `purge` is not implemented here on purpose. When it
 * lands, its verb calls {@link assertBackupFresh} BEFORE it removes anything:
 *
 * - a configured backup that is not fresh (never succeeded, or older than
 *   `maxAge`) → {@link AppBackupStaleError}, and purge refuses;
 * - no `apps.backup` at all → {@link AppBackupConfirmationRequiredError},
 *   and purge asks the operator for an explicit confirmation instead of
 *   refusing outright. Only after an explicit yes does the caller retry with
 *   `{ operatorConfirmed: true }`.
 *
 * That default (refuse-on-stale, confirm-when-unconfigured) is the documented
 * contract this module exists to provide; purge reuses it rather than
 * re-implementing the state.
 */

import { exec } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parseDuration } from "./heartbeat.js"
import {
  appDataPlanRoot,
  configuredAppDataDirs,
  configuredAppStateRoot,
  defaultAppStateRoot,
} from "./app-data-plan.js"

/** The parsed `apps.backup` block. Durations are in milliseconds. */
export interface AppBackupPlan {
  /** Shell command run with the data roots in its environment. */
  command: string
  /** How often the daemon runs the command. */
  frequencyMs: number
  /** How old last success may get before it reads as stale. */
  maxAgeMs: number
}

/** What `daemon_health` reports about the backup hook. `stale` is computed
 *  against the injected clock; it is never persisted. */
export interface AppBackupStatus {
  configured: boolean
  stale: boolean
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  /** Message of the last failed run, if any (never persisted into health). */
  lastError: string | null
  maxAgeMs: number | null
  frequencyMs: number | null
  /** Set when `apps.backup` exists but failed to parse; the block is then
   *  treated as unconfigured (so `assertBackupFresh` asks for a
   *  confirmation) while the operator can still see why. */
  configIssue?: string
}

/** Refused because a configured backup is stale (or has never succeeded). */
export class AppBackupStaleError extends Error {
  readonly code = "app-backup-stale"
  constructor(readonly status: AppBackupStatus) {
    super(
      "refusing: the app-data backup is stale " +
        `(last success: ${status.lastSuccessAt ?? "never"}, max age: ${status.maxAgeMs}ms). ` +
        "Run the configured backup command successfully, then retry.",
    )
    this.name = "AppBackupStaleError"
  }
}

/** Refused because no backup is configured and the operator has not (yet)
 *  explicitly confirmed proceeding without one. */
export class AppBackupConfirmationRequiredError extends Error {
  readonly code = "app-backup-confirmation-required"
  constructor() {
    super(
      "no apps.backup is configured; this destructive action needs an explicit " +
        "operator confirmation. Ask the operator, then retry with { operatorConfirmed: true } " +
        "only after an explicit yes.",
    )
    this.name = "AppBackupConfirmationRequiredError"
  }
}

/** Gate options for {@link assertBackupFresh}: the caller set this only after
 *  an operator explicitly confirmed proceeding with no backup configured. */
export interface AppBackupFreshnessGateOptions {
  operatorConfirmed?: boolean
}

interface AppBackupState {
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  lastError: string | null
}

const EMPTY_STATE: AppBackupState = { lastSuccessAt: null, lastAttemptAt: null, lastError: null }

const DEFAULT_RUN_TIMEOUT_MS = 10 * 60_000

/** How the command is actually invoked — injectable so a test never spawns a
 *  real process. */
export type AppBackupRunner = (command: string, env: NodeJS.ProcessEnv) => Promise<void>

function defaultRunner(): AppBackupRunner {
  return (command, env) =>
    new Promise<void>((resolve, reject) => {
      exec(
        command,
        { env, maxBuffer: 10 * 1024 * 1024, timeout: DEFAULT_RUN_TIMEOUT_MS },
        err => (err ? reject(err) : resolve()),
      )
    })
}

function daemonHome(): string {
  return process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")
}

function defaultStatePath(): string {
  return join(daemonHome(), "app-backup-state.json")
}

let plan: AppBackupPlan | undefined
let configIssue: string | undefined
let state: AppBackupState = { ...EMPTY_STATE }
let clock: () => number = () => Date.now()
let statePath: () => string = defaultStatePath
let runner: AppBackupRunner = defaultRunner()
let stateLoaded = false
let timer: ReturnType<typeof setTimeout> | undefined
let running = false

function asDuration(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Reject a value that would floor to 0ms: a zero-frequency scheduler
    // would back up in a tight loop.
    const ms = Math.floor(raw)
    if (ms <= 0) return undefined
    return ms
  }
  if (typeof raw === "string") {
    const parsed = parseDuration(raw)
    if (parsed !== null && parsed > 0) return parsed
  }
  return undefined
}

/** Parse the raw `apps.backup` block a hand-edited config may hold. Tolerant
 *  like the rest of the config loader: a malformed block is reported, not
 *  thrown on. */
export function parseAppBackupPlan(
  raw: unknown,
): { plan: AppBackupPlan } | { issue: string } | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { issue: "apps.backup must be an object" }
  }
  const block = raw as Record<string, unknown>
  const command = typeof block.command === "string" ? block.command.trim() : ""
  if (command === "") return { issue: "apps.backup.command must be a non-empty string" }
  const frequencyMs = asDuration(block.frequency)
  if (frequencyMs === undefined) {
    return { issue: 'apps.backup.frequency must be a positive duration ("30m", "6h", "1d") or milliseconds' }
  }
  const maxAgeMs = asDuration(block.maxAge)
  if (maxAgeMs === undefined) {
    return { issue: 'apps.backup.maxAge must be a positive duration ("30m", "6h", "1d") or milliseconds' }
  }
  return { plan: { command, frequencyMs, maxAgeMs } }
}

function loadStateFromDisk(): AppBackupState {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<AppBackupState>
    if (!parsed || typeof parsed !== "object") return { ...EMPTY_STATE }
    return {
      lastSuccessAt: typeof parsed.lastSuccessAt === "string" ? parsed.lastSuccessAt : null,
      lastAttemptAt: typeof parsed.lastAttemptAt === "string" ? parsed.lastAttemptAt : null,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
    }
  } catch {
    return { ...EMPTY_STATE }
  }
}

function persistState(): void {
  try {
    const target = statePath()
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8")
    renameSync(tmp, target)
  } catch {
    // Losing the persisted timestamp never breaks the hook; the next
    // successful run rewrites it.
  }
}

/** Capture the `apps` config block at boot. Restart-class, operator-only, the
 *  same shape as {@link setAppDataPlan}: `config_set` never writes it, and a
 *  change is picked up only on the next daemon start. */
export function setAppBackupPlan(apps: unknown): void {
  stopAppBackupScheduler()
  plan = undefined
  configIssue = undefined
  const parsed = parseAppBackupPlan((apps as { backup?: unknown } | undefined)?.backup)
  if (parsed) {
    if ("issue" in parsed) configIssue = parsed.issue
    else plan = parsed.plan
  }
  state = loadStateFromDisk()
  stateLoaded = true
}

function environment(): NodeJS.ProcessEnv {
  const dirs = configuredAppDataDirs()
  return {
    ...process.env,
    AGENTPROTO_DIR: daemonHome(),
    AGENTPROTO_APP_DATA_DIR: appDataPlanRoot(),
    // Per-app data-dir overrides, serialized so a backup tool can reach app
    // data that lives outside the plan root.
    ...(Object.keys(dirs).length > 0
      ? { AGENTPROTO_APP_DATA_DIRS: JSON.stringify(dirs) }
      : {}),
    AGENTPROTO_APP_STATE_DIR: configuredAppStateRoot() ?? defaultAppStateRoot(),
  }
}

function isDue(now: number): boolean {
  if (!plan) return false
  if (state.lastSuccessAt === null) return true
  const last = Date.parse(state.lastSuccessAt)
  if (!Number.isFinite(last)) return true
  return now - last >= plan.frequencyMs
}

/** Run the configured command once, now. Records success (freshness) or the
 *  failure (attempt + error), and persists the state. Returns whether the run
 *  succeeded. A no-op returning false when no backup is configured. */
export async function runAppBackupNow(): Promise<boolean> {
  if (!plan) return false
  if (running) return false
  running = true
  const nowIso = new Date(clock()).toISOString()
  try {
    await runner(plan.command, environment())
    state = { lastSuccessAt: nowIso, lastAttemptAt: nowIso, lastError: null }
    persistState()
    return true
  } catch (err) {
    state = {
      ...state,
      lastAttemptAt: nowIso,
      lastError: err instanceof Error ? err.message : String(err),
    }
    persistState()
    return false
  } finally {
    running = false
  }
}

async function tick(): Promise<void> {
  if (!stateLoaded || running) return
  if (!isDue(clock())) return
  await runAppBackupNow()
}

/** Start the cadence loop. No-op when no backup is configured. The immediate
 *  tick only runs the command when the last success is already older than
 *  `frequency`, so a restart does not force a redundant backup. */
/** The cadence loop: a chained setTimeout, not setInterval — a delay above
 *  2^31-1 ms (~24.8 days, e.g. "30d") makes setInterval clamp to 1ms, which
 *  would run the backup in a tight loop. */
export function startAppBackupScheduler(): void {
  stopAppBackupScheduler()
  if (!plan) return
  const tickAndReschedule = (): void => {
    void tick().finally(() => {
      if (timer === undefined || !plan) return
      timer = setTimeout(tickAndReschedule, Math.min(plan.frequencyMs, 2 ** 31 - 1))
      timer.unref?.()
    })
  }
  void tick()
  timer = setTimeout(tickAndReschedule, Math.min(plan.frequencyMs, 2 ** 31 - 1))
  timer.unref?.()
}

/** Stop the cadence loop (daemon shutdown, or before a plan re-capture). */
export function stopAppBackupScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = undefined
  }
}

/** The `daemon_health` projection. `stale` is computed against the injected
 *  clock and never persisted. With no plan there is nothing to be stale. */
export function appBackupStatus(): AppBackupStatus {
  if (!plan) {
    return {
      configured: false,
      stale: false,
      lastSuccessAt: state.lastSuccessAt,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      maxAgeMs: null,
      frequencyMs: null,
      ...(configIssue ? { configIssue } : {}),
    }
  }
  let stale = true
  if (state.lastSuccessAt !== null) {
    const last = Date.parse(state.lastSuccessAt)
    stale = !Number.isFinite(last) || clock() - last > plan.maxAgeMs
  }
  return {
    configured: true,
    stale,
    lastSuccessAt: state.lastSuccessAt,
    lastAttemptAt: state.lastAttemptAt,
    lastError: state.lastError,
    maxAgeMs: plan.maxAgeMs,
    frequencyMs: plan.frequencyMs,
    ...(configIssue ? { configIssue } : {}),
  }
}

/** The A6 `purge` extension point — call this BEFORE deleting app data.
 *
 *  - Configured and fresh → returns (deletion may proceed).
 *  - Configured but stale / never succeeded → throws {@link AppBackupStaleError}.
 *  - Not configured → throws {@link AppBackupConfirmationRequiredError} unless
 *    the caller passes `{ operatorConfirmed: true }`, which it must set ONLY
 *    after an operator explicitly confirmed proceeding without a backup.
 */
export function assertBackupFresh(opts: AppBackupFreshnessGateOptions = {}): void {
  if (!plan) {
    if (!opts.operatorConfirmed) throw new AppBackupConfirmationRequiredError()
    return
  }
  const status = appBackupStatus()
  if (status.stale) throw new AppBackupStaleError(status)
}

// ── test seams (never used by the daemon) ──────────────────────────────

/** Test seam: replace the clock `stale` is computed against. */
export function setAppBackupClock(fn: () => number): void {
  clock = fn
}

/** Test seam: point the persisted state at a scratch file. */
export function setAppBackupStatePath(path: string): void {
  statePath = () => path
}

/** Test seam: replace the process runner. */
export function setAppBackupRunner(fn: AppBackupRunner): void {
  runner = fn
}

/** Test seam: forget the plan, state, scheduler and overrides. */
export function resetAppBackup(): void {
  stopAppBackupScheduler()
  plan = undefined
  configIssue = undefined
  state = { ...EMPTY_STATE }
  clock = () => Date.now()
  statePath = defaultStatePath
  runner = defaultRunner()
  stateLoaded = false
  running = false
}
