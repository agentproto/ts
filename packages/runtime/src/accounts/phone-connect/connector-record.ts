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
import { fingerprintProcess, isPidAlive, killPid } from "../../tunnels/process-identity.js"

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

function read(workspace: string): ConnectorRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(connectorRecordPath(workspace), "utf8")) as Partial<ConnectorRecord> | null
    const owner = r?.owner
    return isKnown(r) && isKnown(owner) ? { pid: r.pid, identity: r.identity, owner } : undefined
  } catch {
    return undefined
  }
}

const remove = (workspace: string): void => rmSync(connectorRecordPath(workspace), { force: true })

/** Whether the record was written, or why not. */
export type ConnectorRecordOutcome = "recorded" | "no pid" | "not running" | "connector unreadable" | "daemon unreadable"

/** Writes the record of a connector that was just started, and removes it when the connector exits. */
export function recordConnector(workspace: string, proc: SupervisedProcess): ConnectorRecordOutcome {
  const { pid } = proc
  if (pid === null) return "no pid"
  if (!isPidAlive(pid)) return "not running"
  const identity = fingerprintProcess(pid)
  const owner = fingerprintProcess(process.pid)
  // could never be matched, so never stopped
  if (identity === null) return "connector unreadable"
  if (owner === null) return "daemon unreadable"
  const path = connectorRecordPath(workspace)
  mkdirSync(dirname(path), { recursive: true })
  const record: ConnectorRecord = { pid, identity, owner: { pid: process.pid, identity: owner } }
  writeFileSync(path, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
  proc.onExit(() => {
    if (read(workspace)?.pid === pid) remove(workspace)
  })
  return "recorded"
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
