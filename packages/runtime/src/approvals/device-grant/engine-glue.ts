/**
 * What the approvals engine does for the kind `app_device_grant`, kept out of `engine.ts`:
 *  - the kind is reserved: it opens only with the daemon's mark (`mark.ts`), as a personal request (the owner in person),
 *    with no responder sequence, no approver other than a human, no designated operator and no reopening. So no rule,
 *    delegate, timer or session ever answers it: a personal request is decided on the owner's own channels only, a
 *    delegated answer never touches it, and its expiry only ends it;
 *  - its requester is the page that asked (`{ appDevice: { appId, deviceId } }`), never the operator or a session, and that
 *    requester opens no other kind: no line written for the owner or the operator reaches it;
 *  - it is short-lived: its id starts with `apd_`, so the store keeps it in a folder no loader reads (`store.ts`). A restart
 *    closes it, and an older daemon never loads it;
 *  - the engine remembers, in memory, which requests it opened that way, with the function their mark carries; a
 *    request it did not open (or one that survived a restart) writes nothing;
 *  - after the owner's yes, and only then, that function writes the grant, once. Any end of the request (a decision, an
 *    expiry, a cancellation) forgets it, so nothing is kept for a request that is over.
 */

import { ApprovalError, type ApprovalRecord, type ApprovalRequester } from "../types.js"
import { APP_DEVICE_GRANT_KIND, type DeviceGrantOutcome } from "./kind.js"
import { applyOfMark, type DeviceGrantApply } from "./mark.js"
import { EPHEMERAL_APPROVAL_PREFIX } from "../store.js"

export type { DeviceGrantMark } from "./mark.js"

interface OpenInput {
  kind: string
  deviceGrantMark?: unknown
  approver?: string
  approverOperator?: string
  consumableByAgent?: boolean
  originSessionId?: string
  facts?: { responders?: unknown }
  intake?: { personal?: true; reopens?: unknown }
}

/** Both are the same page key of the same app, compared whole. */
export function sameAppDevice(a: ApprovalRequester, b: ApprovalRequester): boolean {
  return "appDevice" in a && "appDevice" in b && a.appDevice.appId === b.appDevice.appId && a.appDevice.deviceId === b.appDevice.deviceId
}

export function createDeviceGrantGlue() {
  const opened = new Map<string, DeviceGrantApply>()
  const outcome = (record: ApprovalRecord, ownerDecided: boolean): DeviceGrantOutcome => {
    // One request, one decision: the entry leaves first, whoever decided, so it is never applied twice nor kept after.
    const apply = opened.get(record.id)
    opened.delete(record.id)
    if (!ownerDecided || record.personal !== true || record.status !== "approved") return { granted: false, reason: "not_owner" }
    if (apply === undefined) return { granted: false, reason: "not_opened_by_daemon" }
    try {
      return apply(record)
    } catch {
      return { granted: false, reason: "apply_failed" }
    }
  }
  return {
    /** Refuse the reserved kind without the daemon's mark, any shape of it someone other than the owner could answer, and any requester but the page of its app. */
    assertMayOpen(input: OpenInput & { appId?: string }, requester: ApprovalRequester): void {
      const device = "appDevice" in requester ? requester.appDevice : undefined
      if (input.kind !== APP_DEVICE_GRANT_KIND) {
        if (device !== undefined) throw new ApprovalError("field_not_allowed", `a page holding a device key opens the kind "${APP_DEVICE_GRANT_KIND}" only`)
        return
      }
      if (applyOfMark(input.deviceGrantMark) === undefined) {
        throw new ApprovalError("field_not_allowed", `the kind "${APP_DEVICE_GRANT_KIND}" is reserved to the daemon's device-grant routes`)
      }
      const ownerOnly = input.intake?.personal === true && input.intake.reopens === undefined && input.facts?.responders === undefined &&
        (input.approver === undefined || input.approver === "human") && input.approverOperator === undefined && input.consumableByAgent !== true && input.originSessionId === undefined
      if (!ownerOnly) throw new ApprovalError("field_not_allowed", `the kind "${APP_DEVICE_GRANT_KIND}" is answered by the owner in person only`)
      if (device === undefined || device.appId === "" || device.appId !== input.appId || !/^[0-9a-f]{64}$/.test(device.deviceId)) {
        throw new ApprovalError("field_not_allowed", `the kind "${APP_DEVICE_GRANT_KIND}" is requested by the page of its app, named with its whole key fingerprint, never by the operator or a session`)
      }
    },
    /** The id prefix of a new request: this kind is short-lived (`apd_`, never reloaded, `store.ts`); every other `apr_`. */
    idPrefixOf(kind: string): string {
      return kind === APP_DEVICE_GRANT_KIND ? EPHEMERAL_APPROVAL_PREFIX : "apr_"
    },
    noteOpened(input: { kind: string; deviceGrantMark?: unknown }, record: ApprovalRecord): void {
      const apply = applyOfMark(input.deviceGrantMark)
      if (input.kind === APP_DEVICE_GRANT_KIND && apply !== undefined && record.personal === true) opened.set(record.id, apply)
    },
    /** A request that ended (expired, cancelled, or any decision, including one made without a human): forgotten, nothing is written. Any id is accepted. */
    forget(id: string): void {
      opened.delete(id)
    },
    /** How many requests are remembered: for tests. */
    openedCount: (): number => opened.size,
    /**
     * The record once decided: for an approved request of this kind, with what its yes wrote (`deviceGrantOutcome`); a
     * refused one is forgotten. Any other record comes back as it is. `ownerDecided`: the decision is the owner's, signed.
     */
    afterDecision(record: ApprovalRecord, ownerDecided: boolean): ApprovalRecord {
      if (record.kind !== APP_DEVICE_GRANT_KIND || record.decision === undefined) return record
      if (record.decision.decision !== "approved") {
        opened.delete(record.id)
        return record
      }
      return { ...record, deviceGrantOutcome: outcome(record, ownerDecided) }
    },
  }
}
