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

/** How long the identity of a process that was just started may stay unreadable. Seen in CI: up to 4 ms. */
const IDENTITY_WAIT_MS = 200

/**
 * The identity of a process that was just started. On Linux its command line reads as empty until the kernel is done
 * loading the program, and the spawn returns a little before that: the process runs, and has no identity yet. So it is
 * read again until it has one. Always at least twice: elsewhere a system command answers (PowerShell on Windows), and
 * it may time out once.
 */
function identityOfNew(pid: number): string | null {
  const end = performance.now() + IDENTITY_WAIT_MS
  for (let reads = 1; ; reads++) {
    const identity = fingerprintProcess(pid)
    if (identity !== null || (reads > 1 && performance.now() >= end)) return identity
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1) // 1 ms; the caller needs the record before anything else runs
  }
}

/**
 * Writes the record of a connector that was just started, and removes it when the connector exits. Throws when a
 * connector that runs cannot be recorded: the one who started it then stops it at once, since no later start could.
 *
 * One exception: where the daemon cannot read even its own identity, no process has one. The door still opens there,
 * without a record, and says so.
 */
export function recordConnector(workspace: string, proc: SupervisedProcess): void {
  const { pid } = proc
  if (pid === null || !isPidAlive(pid)) return // nothing runs, so nothing to stop later
  const owner = identityOfNew(process.pid)
  if (owner === null) {
    console.error("phone-connect: this machine does not let the daemon identify a process; if the daemon is killed, the connector has to be stopped by hand")
    return
  }
  const identity = identityOfNew(pid)
  if (identity === null) throw new Error("phone-connect: the connector is stopped, it could not be recorded (its identity cannot be read)")
  const path = connectorRecordPath(workspace)
  mkdirSync(dirname(path), { recursive: true })
  const record: ConnectorRecord = { pid, identity, owner: { pid: process.pid, identity: owner } }
  writeFileSync(path, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
  proc.onExit(() => {
    if (read(workspace)?.pid === pid) remove(workspace)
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
