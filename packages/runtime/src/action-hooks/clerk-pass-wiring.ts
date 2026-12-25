/**
 * The daemon's clerk pass runner: the package's runner with the daemon's
 * dependencies behind each arm (routine registrar, command allowlist and cwd
 * anchor, and the board arm over the task ledger).
 */

import { createClerkPassRunner, type BoardClerkLedger } from "@agentproto/clerk"

import { isCommandAllowed, loadAllowlistEntries } from "../command-allowlist.js"
import { makeCwdAnchor } from "../command-tools.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { createBoardClerkRunner } from "./clerk-board-runner.js"

export interface DaemonClerkPassRunnerOptions {
  triggerRoutine: (routineId: string) => Promise<unknown> | unknown
  workspace: string
  sessions: { get(id: string): SessionDescriptor | undefined }
  /** The task ledger, read per pass (the gateway builds it after the clerk). */
  ledger: () => BoardClerkLedger | undefined
}

export function createDaemonClerkPassRunner(opts: DaemonClerkPassRunnerOptions) {
  return createClerkPassRunner({
    triggerRoutine: opts.triggerRoutine,
    runBoardClerk: createBoardClerkRunner({ sessions: opts.sessions, ledger: opts.ledger }),
    // The command arm is default-deny: same allowlist as `command_execute`.
    allowCommand: async spec =>
      isCommandAllowed(await loadAllowlistEntries(opts.workspace), spec.command, spec.args),
    anchorCwd: (sessionCwd, cwd) => makeCwdAnchor(sessionCwd)(cwd),
  })
}
