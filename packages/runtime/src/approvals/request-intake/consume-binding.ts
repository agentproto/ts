/** What the call that consumes an approval holds against the request: its target and its subjects. */

import { ApprovalError, type ApprovalRecord } from "../types.js"
import { targetOfRecord } from "./lookup.js"
import { subjectsCovered } from "./subjects.js"

export interface ConsumeBinding {
  /** The target of the call now consuming. Absent: not checked. */
  target?: string
  /** The subjects the call has now, normalised by the daemon. A new one asks again. */
  subjects?: readonly string[]
  /** The approval a call was launched on (held for it). A held approval is consumed with this binding only. */
  reservedApprovalId?: string
}

export function checkConsumeBinding(record: ApprovalRecord, bind: ConsumeBinding | undefined): void {
  // A held approval belongs to the one call it was held for: any consume without its binding is refused.
  if (record.reservedFor !== undefined && bind?.reservedApprovalId !== record.id) {
    throw new ApprovalError("approval_reserved", `approval ${record.id} is held for another call of the app`)
  }
  if (!bind) return
  if (bind.target !== undefined && targetOfRecord(record) !== bind.target) {
    throw new ApprovalError("target_mismatch", `approval ${record.id} was given for another target`)
  }
  if (bind.subjects !== undefined && !subjectsCovered(record.subjects, bind.subjects)) {
    throw new ApprovalError("subject_not_covered", `approval ${record.id} does not cover every subject of this call; ask again`)
  }
}
