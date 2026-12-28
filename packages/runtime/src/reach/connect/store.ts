/**
 * Durable metadata for REACH connections: `~/.agentproto/reach/connections.json`
 * (0600 file, 0700 directory, atomic writes). No token is ever written here:
 * records hold only public connection metadata, the cursor and the last
 * completed test result.
 *
 * `staging.json` records a connection whose secret is being written before it
 * is published; startup rolls it back (deletes the secret) when no connection
 * exists for it, or clears it when the connection was committed.
 */

import { randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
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
}

export const REACH_CONNECTIONS_FILE = "connections.json"
export const REACH_STAGING_FILE = "staging.json"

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

export function defaultReachConnectDir(): string {
  return join(agentprotoHome(), "reach")
}

export function createFileReachConnectionStore(opts: { dir?: string } = {}): ReachConnectionStore {
  const dir = opts.dir ?? defaultReachConnectDir()
  const connectionsPath = join(dir, REACH_CONNECTIONS_FILE)
  const stagingPath = join(dir, REACH_STAGING_FILE)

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

  async function readJson(path: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as unknown
    } catch {
      return undefined
    }
  }

  return {
    async loadConnections() {
      const data = await readJson(connectionsPath)
      if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.connections)) return []
      return data.connections.filter(isConnectionRecord).map(record => ({ ...record }))
    },
    async saveConnections(connections) {
      await atomicWrite(connectionsPath, JSON.stringify({ version: 1, connections }, null, 2))
    },
    async readStaging() {
      const data = await readJson(stagingPath)
      return isStagingEntry(data) ? data : undefined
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
  }
}

/** Exported for tests that create isolated directories. */
export function reachConnectFilesIn(dir: string): { connections: string; staging: string } {
  return { connections: join(dir, REACH_CONNECTIONS_FILE), staging: join(dir, REACH_STAGING_FILE) }
}

/** Parent directory of a store file, kept for callers that verify the mode. */
export function reachConnectDirOf(file: string): string {
  return dirname(file)
}
