/**
 * The connector of the door outlives a daemon that is killed (`kill -9`): nobody is left to stop it. Its pid and
 * identity are written next to its log while it runs, with those of the daemon that started it, so the next start can
 * stop it. No token, no address.
 *
 * A process is only ever stopped when its identity (command line and start time, `tunnels/process-identity.ts`) is
 * the one that was written, and the daemon that wrote it is gone. If either cannot be read, nothing is stopped.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type { SupervisedProcess } from "../../remote-providers/process-supervisor.js"
import {
  fingerprintProcess,
  isPidAlive,
  killPid,
  readIdentityWithRetry,
  type IdentityRetryHandle,
} from "../../tunnels/process-identity.js"

interface Known {
  readonly pid: number
  readonly identity: string
}
interface ConnectorRecord extends Known {
  readonly owner: Known
}

export const connectorRecordPath = (workspace: string): string => join(workspace, ".agentproto", "phone-connect-connector.json")

const isKnown = (k: Partial<Known> | null | undefined): k is Known =>
  typeof k?.pid === "number" && Number.isInteger(k.pid) && k.pid > 0 && typeof k.identity === "string"

function parseRecord(raw: string): ConnectorRecord | undefined {
  try {
    const r = JSON.parse(raw) as Partial<ConnectorRecord> | null
    const owner = r?.owner
    return isKnown(r) && isKnown(owner) ? { pid: r.pid, identity: r.identity, owner } : undefined
  } catch {
    return undefined
  }
}

function read(workspace: string): ConnectorRecord | undefined {
  try {
    return parseRecord(readFileSync(connectorRecordPath(workspace), "utf8"))
  } catch {
    return undefined
  }
}

const remove = (workspace: string): void => rmSync(connectorRecordPath(workspace), { force: true })

/** The latest launch per workspace. A delayed retry of an older launch must never write over it or recreate it. */
const latestLaunch = new Map<string, symbol>()

export interface RecordConnectorDeps {
  /** Process identity reader. Defaults to `fingerprintProcess`. */
  fingerprint?: (pid: number) => string | null
  /** Process liveness probe. Defaults to `isPidAlive`. */
  isAlive?: (pid: number) => boolean
  /** Runs `fn` once after `ms` and returns a cancel function. Defaults to an unref'd timer. */
  after?: (ms: number, fn: () => void) => () => void
  /** Clock used for the time budget. Defaults to `Date.now`. */
  now?: () => number
  /** Warning sink. Defaults to `console.warn`. */
  warn?: (line: string) => void
  /** Delays between identity reads. Defaults to 50, 100, 200, 400, 800 and 1600ms. */
  retryDelaysMs?: readonly number[]
  /** Total time budget for reading both identities. Defaults to 5000ms. */
  retryWindowMs?: number
}

const defaultWarn = (line: string): void => console.warn(line)

/**
 * Writes the record of a connector that was just started, and removes it when the connector exits.
 * The first read happens right away; a failed read is retried for a bounded time while the process runs,
 * without keeping the daemon alive. Nothing is written for a process that ended or was replaced.
 */
export function recordConnector(workspace: string, proc: SupervisedProcess, deps: RecordConnectorDeps = {}): void {
  const { pid } = proc
  const fingerprint = deps.fingerprint ?? fingerprintProcess
  const alive = deps.isAlive ?? isPidAlive
  const warn = deps.warn ?? defaultWarn
  if (pid === null || !alive(pid)) return

  const path = connectorRecordPath(workspace)
  const token = Symbol("connector-launch")
  latestLaunch.set(workspace, token)

  let exited = false
  let stopped = false
  let ownerIdentity: string | null = null
  let retry: IdentityRetryHandle | null = null

  const stop = (): void => {
    stopped = true
    retry?.cancel()
    retry = null
  }
  const stillCurrent = (): boolean => !stopped && !exited && latestLaunch.get(workspace) === token

  proc.onExit(() => {
    exited = true
    stop()
    if (latestLaunch.get(workspace) === token) latestLaunch.delete(workspace)
    // Its own record only, even when a newer launch took over and has not written one yet.
    if (read(workspace)?.pid === pid) remove(workspace)
  })

  const write = (identity: string, owner: string): void => {
    if (!stillCurrent()) return stop()
    mkdirSync(dirname(path), { recursive: true })
    const record: ConnectorRecord = { pid, identity, owner: { pid: process.pid, identity: owner } }
    writeFileSync(path, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
    stop()
  }

  retry = readIdentityWithRetry<{ identity: string; owner: string }>({
    after: deps.after,
    now: deps.now,
    retryDelaysMs: deps.retryDelaysMs,
    retryWindowMs: deps.retryWindowMs,
    // After a failed read, the launched child may have exited and its pid been reused: never write then.
    isWanted: () => stillCurrent() && alive(pid),
    read: () => {
      const identity = fingerprint(pid)
      if (ownerIdentity === null) ownerIdentity = fingerprint(process.pid)
      return identity !== null && ownerIdentity !== null ? { identity, owner: ownerIdentity } : null
    },
    onRead: ({ identity, owner }) => write(identity, owner),
    onGiveUp: () => {
      warn("[phone-connect] the connector identity could not be read; the connector will not be recorded")
      stop()
    },
  })
}

/** Stops the connector a dead daemon left behind, if there is one. Called when the door is made, before any gesture. */
export function stopLeftConnector(workspace: string): void {
  const r = read(workspace)
  if (!r) return
  if (isPidAlive(r.owner.pid)) {
    const owner = fingerprintProcess(r.owner.pid)
    if (owner === null || owner === r.owner.identity) return
  }
  // SIGKILL: it holds nothing to save, and nothing waits for it
  if (isPidAlive(r.pid) && fingerprintProcess(r.pid) === r.identity) killPid(r.pid, "SIGKILL")
  remove(workspace)
}
