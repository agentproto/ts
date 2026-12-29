/**
 * Durable metadata for REACH connections: `~/.agentproto/reach/connections.json`
 * (0600 file, 0700 directory, atomic writes). No token is ever written here:
 * records hold only public connection metadata, the cursor and the last
 * completed test result.
 *
 * `staging.json` records a connection whose secret is being written before it
 * is published; it is kept until the secret is confirmed deleted (or the
 * connection is confirmed present), so a failed cleanup is retried later.
 *
 * The directory is reserved to one orchestrator by an exclusive `lock.json`
 * (pid + owner): a second instance is refused with a clear error, and a lock
 * left by a crashed process (dead pid) is reclaimed.
 */

import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { chmod, link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import type { ConnectErrorCode } from "@agentproto/reach"
import { agentprotoHome } from "../../agentproto-home.js"
import { isPidReused, launchedPid, type PidIdentity } from "../../sessions/pid-identity.js"
import type { ReachSecretRef } from "./secrets.js"

export interface ReachTestResult {
  testId: string
  status: "completed" | "failed"
  answer?: string
  startedAt?: string
  answeredAt?: string
  error?: ConnectErrorCode
}

export interface ReachConnectionRecord {
  version: 1
  id: string
  kind: string
  botId: string
  username?: string
  name?: string
  chatId: string
  senderId: string
  secretRef: ReachSecretRef
  /** Backend that actually stored the secret; reads and deletes target it. */
  secretBackend?: string
  createdAt: string
  cursor?: string
  recentUpdateIds?: string[]
  lastTest?: ReachTestResult
}

export interface ReachStagingEntry {
  connectionId: string
  secretRef: ReachSecretRef
  /** Backend that received (or was about to receive) the secret. */
  backend: string
  createdAt: string
}

/** Test-only timing hooks for the cross-process lock races. */
export interface ReachLockTestHooks {
  beforeLockPublish?: () => Promise<void> | void
  beforeLockReclaim?: () => Promise<void> | void
}

export interface ReachConnectionStoreOptions {
  dir?: string
  hooks?: ReachLockTestHooks
}

export interface ReachConnectionStore {
  loadConnections(): Promise<ReachConnectionRecord[]>
  saveConnections(connections: readonly ReachConnectionRecord[]): Promise<void>
  readStaging(): Promise<ReachStagingEntry | undefined>
  writeStaging(entry: ReachStagingEntry): Promise<void>
  clearStaging(): Promise<void>
  acquireLock(owner: string): Promise<void>
  releaseLock(owner: string): Promise<void>
}

export const REACH_CONNECTIONS_FILE = "connections.json"
export const REACH_STAGING_FILE = "staging.json"
export const REACH_LOCK_FILE = "lock.json"

/** The metadata file exists but could not be read, parsed or validated. Never
 *  treated as a fresh install: mutations and reconciliation stay suspended. */
export class ReachStoreUnreadableError extends Error {
  readonly code = "store_unreadable" as const
}

/** Another live instance owns the connection directory. */
export class ReachStoreLockedError extends Error {
  readonly code = "store_locked" as const
  constructor(readonly pid?: number, readonly detail?: string) {
    super(
      detail ?? (pid !== undefined
        ? `reach connection store is locked by another instance (pid ${pid})`
        : "reach connection store is locked by another instance"),
    )
    this.name = "ReachStoreLockedError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isSecretRef(value: unknown): value is ReachSecretRef {
  return isRecord(value) && typeof value.service === "string" && typeof value.account === "string"
}

function isNullableString(value: unknown): boolean {
  return value === undefined || typeof value === "string"
}

function isTestResult(value: unknown): value is ReachTestResult {
  return (
    isRecord(value) &&
    typeof value.testId === "string" &&
    (value.status === "completed" || value.status === "failed") &&
    isNullableString(value.answer) &&
    isNullableString(value.startedAt) &&
    isNullableString(value.answeredAt) &&
    isNullableString(value.error)
  )
}

function isConnectionRecord(value: unknown): value is ReachConnectionRecord {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.id === "string" &&
    typeof value.kind === "string" &&
    typeof value.botId === "string" &&
    isNullableString(value.username) &&
    isNullableString(value.name) &&
    typeof value.chatId === "string" &&
    typeof value.senderId === "string" &&
    typeof value.createdAt === "string" &&
    isSecretRef(value.secretRef) &&
    isNullableString(value.secretBackend) &&
    isNullableString(value.cursor) &&
    (value.recentUpdateIds === undefined ||
      (Array.isArray(value.recentUpdateIds) && value.recentUpdateIds.every(x => typeof x === "string"))) &&
    (value.lastTest === undefined || isTestResult(value.lastTest))
  )
}

function isStagingEntry(value: unknown): value is ReachStagingEntry {
  return (
    isRecord(value) &&
    typeof value.connectionId === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.backend === "string" &&
    isSecretRef(value.secretRef)
  )
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function defaultReachConnectDir(): string {
  return join(agentprotoHome(), "reach")
}

interface LockRecord {
  pid: number
  owner: string
  token?: string
  startedAt: string
  processStartedAt?: number
  pidIdentity?: PidIdentity
}

type LockRead = { state: "missing" } | { state: "unreadable" } | { state: "ok"; record: LockRecord }

async function processStartTimeMs(pid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const close = stat.lastIndexOf(")")
      if (close < 0) return undefined
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      const ticks = Number.parseInt(fields[19] ?? "", 10)
      const procStat = readFileSync("/proc/stat", "utf8")
      const btimeLine = procStat.split("\n").find(line => line.startsWith("btime "))
      const btime = btimeLine ? Number.parseInt(btimeLine.slice(6).trim(), 10) : Number.NaN
      if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return undefined
      return btime * 1000 + ticks * 10
    } catch {
      // fall through to ps
    }
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 1000,
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (!out) return undefined
    const ms = Date.parse(out)
    return Number.isFinite(ms) ? ms : undefined
  } catch {
    return undefined
  }
}

async function holderIsAlive(record: LockRecord): Promise<boolean> {
  if (!isPidAlive(record.pid)) return false
  if (record.pidIdentity && isPidReused(record.pid, record.pidIdentity)) return false
  const actualStart = await processStartTimeMs(record.pid)
  if (actualStart !== undefined) {
    const toleranceMs = 2500
    if (
      typeof record.processStartedAt === "number" &&
      Math.abs(actualStart - record.processStartedAt) > toleranceMs
    ) {
      return false
    }
    const lockAt = Date.parse(record.startedAt)
    if (Number.isFinite(lockAt) && lockAt + toleranceMs < actualStart) return false
  }
  return true
}

async function readLockFile(path: string): Promise<LockRead> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" }
    return { state: "unreadable" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return { state: "unreadable" }
  }
  if (!isRecord(parsed)) return { state: "unreadable" }
  const pid = parsed.pid
  const owner = parsed.owner
  const startedAt = parsed.startedAt
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof owner !== "string" ||
    typeof startedAt !== "string"
  ) {
    return { state: "unreadable" }
  }
  const record: LockRecord = {
    pid,
    owner,
    startedAt,
    ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
    ...(typeof parsed.processStartedAt === "number" ? { processStartedAt: parsed.processStartedAt } : {}),
    ...(isRecord(parsed.pidIdentity) ? { pidIdentity: parsed.pidIdentity as PidIdentity } : {}),
  }
  return { state: "ok", record }
}

export function createFileReachConnectionStore(opts: ReachConnectionStoreOptions = {}): ReachConnectionStore {
  const dir = opts.dir ?? defaultReachConnectDir()
  const connectionsPath = join(dir, REACH_CONNECTIONS_FILE)
  const stagingPath = join(dir, REACH_STAGING_FILE)
  const lockPath = join(dir, REACH_LOCK_FILE)
  const guardPath = `${lockPath}.guard`

  async function ensureDir(): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  }

  async function atomicWrite(path: string, text: string): Promise<void> {
    await ensureDir()
    const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`)
    try {
      await writeFile(temp, text, { encoding: "utf8", mode: 0o600 })
      await chmod(temp, 0o600)
      await rename(temp, path)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }
  }

  /** Missing file only on ENOENT; any other read trouble, bad JSON or a
   *  malformed shape is unreadable, never an empty store. */
  async function readJsonStrict(path: string, label: string): Promise<unknown> {
    let raw: string
    try {
      raw = await readFile(path, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw new ReachStoreUnreadableError(`${label} could not be read`)
    }
    try {
      return JSON.parse(raw) as unknown
    } catch {
      throw new ReachStoreUnreadableError(`${label} is not valid JSON`)
    }
  }

  async function createExclusive(path: string, data: string, beforePublish?: () => Promise<void> | void): Promise<boolean> {
    await ensureDir()
    const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`)
    try {
      await writeFile(temp, data, { encoding: "utf8", mode: 0o600, flag: "wx" })
      await chmod(temp, 0o600)
      await beforePublish?.()
      try {
        await link(temp, path)
        return true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false
        throw err
      }
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  function makeLockRecord(owner: string): LockRecord {
    const identity = launchedPid(process.pid).pidIdentity
    return {
      pid: process.pid,
      owner,
      token: randomBytes(8).toString("hex"),
      startedAt: new Date().toISOString(),
      processStartedAt: Math.round(Date.now() - process.uptime() * 1000),
      ...(identity ? { pidIdentity: identity } : {}),
    }
  }

  function guardRecoveryError(): ReachStoreLockedError {
    const command = process.platform === "win32"
      ? `Remove-Item -LiteralPath '${guardPath.replaceAll("'", "''")}'`
      : `rm -- '${guardPath.replaceAll("'", "'\\''")}'`
    return new ReachStoreLockedError(
      undefined,
      `Reach Connect could not start because its store guard remains at ${JSON.stringify(guardPath)}. ` +
        `Stop all daemons using this directory, verify no process is using it, then run: ${command}`,
    )
  }

  /** Short-lived advisory guard serializing every lock inspect/create/reclaim
   *  and release across processes. Never published empty (temp + hard link). */
  async function acquireGuard(record: LockRecord, releasing = false): Promise<LockRecord> {
    const guard: LockRecord = {
      ...record,
      owner: `guard:${record.owner}`,
      token: `${record.token}:guard`,
    }
    const deadline = releasing ? Infinity : performance.now() + 250
    do {
      if (await createExclusive(guardPath, JSON.stringify(guard))) return guard
      const holder = await readLockFile(guardPath)
      if (holder.state === "missing") continue
      if (holder.state === "unreadable") throw guardRecoveryError()
      if (await holderIsAlive(holder.record)) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 25)
          if (releasing) timer.unref()
        })
        continue
      }
      // Never remove a guard owned by another process. A check followed by
      // rename or unlink cannot prove that the path still names that guard.
      throw guardRecoveryError()
    } while (performance.now() < deadline)
    throw new ReachStoreLockedError()
  }

  async function releaseGuardFile(guard: LockRecord): Promise<void> {
    const current = await readLockFile(guardPath)
    if (
      current.state === "ok" &&
      current.record.owner === guard.owner &&
      current.record.token === guard.token
    ) {
      await unlink(guardPath).catch(err => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      })
    }
  }

  // --- lock helpers below ---
  return {
    async loadConnections() {
      const data = await readJsonStrict(connectionsPath, "reach connection index")
      if (data === undefined) return []
      if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.connections)) {
        throw new ReachStoreUnreadableError("reach connection index is invalid")
      }
      if (!data.connections.every(isConnectionRecord)) {
        throw new ReachStoreUnreadableError("reach connection index has an invalid entry")
      }
      return data.connections.map(record => ({ ...record }))
    },
    async saveConnections(connections) {
      await atomicWrite(connectionsPath, JSON.stringify({ version: 1, connections }, null, 2))
    },
    async readStaging() {
      const data = await readJsonStrict(stagingPath, "reach staging journal")
      if (data === undefined) return undefined
      if (!isStagingEntry(data)) throw new ReachStoreUnreadableError("reach staging journal is invalid")
      return data
    },
    async writeStaging(entry) {
      await atomicWrite(stagingPath, JSON.stringify(entry))
    },
    async clearStaging() {
      try {
        await unlink(stagingPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      }
    },
    async acquireLock(owner) {
      await ensureDir()
      const record = makeLockRecord(owner)
      for (let attempt = 0; attempt < 8; attempt++) {
        const observed = await readLockFile(lockPath)
        if (observed.state === "unreadable") throw new ReachStoreLockedError()
        if (observed.state === "ok") {
          if (await holderIsAlive(observed.record)) throw new ReachStoreLockedError(observed.record.pid)
          await opts.hooks?.beforeLockReclaim?.()
        }
        const guard = await acquireGuard(record)
        try {
          const current = await readLockFile(lockPath)
          if (current.state === "unreadable") throw new ReachStoreLockedError()
          if (current.state === "ok") {
            if (observed.state !== "ok" || JSON.stringify(current.record) !== JSON.stringify(observed.record)) continue
            // The dead owner observed outside the guard still owns the slot.
            await unlink(lockPath)
          }
          if (await createExclusive(lockPath, JSON.stringify(record), opts.hooks?.beforeLockPublish)) return
          throw new ReachStoreLockedError()
        } finally {
          await releaseGuardFile(guard)
        }
      }
      throw new ReachStoreLockedError()
    },
    async releaseLock(owner) {
      const guard = await acquireGuard(makeLockRecord(`release:${owner}`), true)
      try {
        const current = await readLockFile(lockPath)
        if (current.state === "ok" && current.record.owner === owner) {
          await unlink(lockPath).catch(err => {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
          })
        }
      } finally {
        await releaseGuardFile(guard)
      }
    },
  }
}

/** Exported for tests that create isolated directories. */
export function reachConnectFilesIn(dir: string): { connections: string; staging: string; lock: string } {
  return {
    connections: join(dir, REACH_CONNECTIONS_FILE),
    staging: join(dir, REACH_STAGING_FILE),
    lock: join(dir, REACH_LOCK_FILE),
  }
}

/** Parent directory of a store file, kept for callers that verify the mode. */
export function reachConnectDirOf(file: string): string {
  return dirname(file)
}
