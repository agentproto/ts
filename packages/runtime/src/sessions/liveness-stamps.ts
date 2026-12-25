/**
 * Read-time liveness stamps of a session descriptor: the status-derived
 * `alive`, the local OS process check and the sandbox provider-liveness
 * verdict. Ephemeral projections, never persisted.
 */

import type { SessionDescriptor } from "./descriptor.js"
import { isRecordedProcessAlive } from "./pid-identity.js"
import { sandboxLedgerLookup, type SandboxLedgerLookup } from "../sandbox/ledger.js"

/** Stamp the derived `desc.alive` liveness signal (§SessionDescriptor.alive):
 *  true iff the row's status counts as alive — the same "running" or
 *  "starting" test `validateAgentTurn` (and every internal isAlive check)
 *  uses. Mutates `desc` in place; called at read time, never persisted. */
function stampAlive(desc: SessionDescriptor): void {
  desc.alive = desc.status === "running" || desc.status === "starting"
}

/** Read-time liveness projection for BOTH planes: the local OS process
 *  (`stampProcessAlive`, which also stamps the status-derived `alive`
 *  above) and, for remote sandbox sessions, the box's provider-liveness
 *  ledger verdict (`stampSandboxLiveness`). A pass over many rows passes ONE
 *  `sandboxLedgerLookup()` so the ledger file is read once, not per row. */
export function stampReadLiveness(desc: SessionDescriptor, ledger: SandboxLedgerLookup = sandboxLedgerLookup()): void {
  stampProcessAlive(desc)
  stampSandboxLiveness(desc, ledger)
}

/** Compute `desc.processAlive` from `desc.pid` via the standard POSIX
 *  "signal 0" check — `process.kill(pid, 0)` throws `ESRCH` (or
 *  `EPERM`, treated as "exists but not ours") when the process is
 *  dead, and is a no-op (no actual signal delivered) when it succeeds,
 *  plus the recorded `pidIdentity`, so a reused pid reads as dead.
 *  Mutates `desc` in place; called at read time (list()/get()) rather
 *  than persisted, since it's a live OS query that goes stale the
 *  instant it's written to disk. Also stamps the status-derived
 *  `alive` signal, so every read path that refreshes processAlive
 *  refreshes liveness too. */
export function stampProcessAlive(desc: SessionDescriptor): void {
  stampAlive(desc)
  if (desc.pid === null || desc.pid === undefined) {
    delete desc.processAlive
    return
  }
  desc.processAlive = isRecordedProcessAlive(desc.pid, desc.pidIdentity)
}

/** Project the ledger's provider-liveness verdict (`sandboxAlive`/`sandboxCheckedAt`,
 *  stamped by `GET /sandboxes/:id/alive`, `sandbox list`'s probe, or a reconnect
 *  that hit not-found) onto a REMOTE row at read time: ephemeral like
 *  `stampProcessAlive`, the only box-death signal of a row with no local PID.
 *  Fields deleted for local rows and never-probed boxes (absent is not "alive"). */
function stampSandboxLiveness(desc: SessionDescriptor, ledger: SandboxLedgerLookup): void {
  if (!desc.sandboxId) {
    delete desc.sandboxAlive
    delete desc.sandboxCheckedAt
    return
  }
  const row = ledger(desc.sandboxId)
  if (!row || row.sandboxAlive === undefined) {
    delete desc.sandboxAlive
    delete desc.sandboxCheckedAt
    return
  }
  desc.sandboxAlive = row.sandboxAlive
  desc.sandboxCheckedAt = row.sandboxCheckedAt
}
