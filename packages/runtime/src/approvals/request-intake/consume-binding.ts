/** What the call that consumes an approval holds against the request: its target and its subjects. */

import { ApprovalError, type ApprovalRecord } from "../types.js"
import { targetOfRecord } from "./lookup.js"
import { subjectsCovered } from "./subjects.js"

export interface ConsumeBinding {
  /** The target of the call now consuming. Absent: not checked. */
  target?: string
  /** The subjects the call has now, normalised by the daemon. A new one asks again. */
  subjects?: readonly string[]
}

export function checkConsumeBinding(record: ApprovalRecord, bind: ConsumeBinding | undefined): void {
  if (!bind) return
  if (bind.target !== undefined && targetOfRecord(record) !== bind.target) {
    throw new ApprovalError("target_mismatch", `approval ${record.id} was given for another target`)
  }
  if (bind.subjects !== undefined && !subjectsCovered(record.subjects, bind.subjects)) {
    throw new ApprovalError("subject_not_covered", `approval ${record.id} does not cover every subject of this call; ask again`)
  }
}
