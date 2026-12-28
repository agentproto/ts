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
import { chmod, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import type { ConnectErrorCode } from "@agentproto/reach"
import { agentprotoHome } from "../../agentproto-home.js"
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
  createdAt: string
  cursor?: string
  recentUpdateIds?: string[]
  lastTest?: ReachTestResult
}

export interface ReachStagingEntry {
  connectionId: string
  secretRef: ReachSecretRef
  createdAt: string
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
  constructor(readonly pid?: number) {
    super(
      pid !== undefined
        ? `reach connection store is locked by another instance (pid ${pid})`
        : "reach connection store is locked by another instance",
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

function isConnectionRecord(value: unknown): value is ReachConnectionRecord {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.id === "string" &&
    typeof value.kind === "string" &&
    typeof value.botId === "string" &&
    typeof value.chatId === "string" &&
    typeof value.senderId === "string" &&
    typeof value.createdAt === "string" &&
    isSecretRef(value.secretRef)
  )
}

function isStagingEntry(value: unknown): value is ReachStagingEntry {
  return (
    isRecord(value) &&
    typeof value.connectionId === "string" &&
    typeof value.createdAt === "string" &&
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

export function createFileReachConnectionStore(opts: { dir?: string } = {}): ReachConnectionStore {
  const dir = opts.dir ?? defaultReachConnectDir()
  const connectionsPath = join(dir, REACH_CONNECTIONS_FILE)
  const stagingPath = join(dir, REACH_STAGING_FILE)
  const lockPath = join(dir, REACH_LOCK_FILE)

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
      for (let attempt = 0; attempt < 3; attempt++) {
        let handle: Awaited<ReturnType<typeof open>>
        try {
          handle = await open(lockPath, "wx", 0o600)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
          let raw: string
          try {
            raw = await readFile(lockPath, "utf8")
          } catch (readErr) {
            if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue
            throw readErr
          }
          let parsed: { pid?: unknown } | undefined
          try {
            parsed = JSON.parse(raw) as { pid?: unknown }
          } catch {
            parsed = undefined
          }
          const pid = typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
            ? parsed.pid
            : undefined
          if (pid !== undefined && isPidAlive(pid)) throw new ReachStoreLockedError(pid)
          // Dead owner (or torn lock file from a crash): reclaim it.
          await unlink(lockPath).catch(err => {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
          })
          continue
        }
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, owner, startedAt: new Date().toISOString() }))
          await chmod(lockPath, 0o600).catch(() => undefined)
        } finally {
          await handle.close()
        }
        return
      }
      throw new ReachStoreLockedError()
    },
    async releaseLock(owner) {
      try {
        const raw = await readFile(lockPath, "utf8")
        const parsed = JSON.parse(raw) as { owner?: unknown }
        if (parsed.owner !== owner) return
        await unlink(lockPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === "ENOENT" || err instanceof SyntaxError) return
        throw err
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
