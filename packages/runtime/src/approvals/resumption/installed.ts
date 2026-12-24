/**
 * The running delivery, for the tools that read an approval back (`approval_get`, `approval_wait`): they
 * tell it that the conversation that asked has taken the answer up. One per daemon, set by
 * `wireApprovalWake`. Absent in a host with no approvals home: nothing is durable then.
 */

import type { ResumptionDelivery } from "./delivery.js"

let installed: ResumptionDelivery | undefined

export const installResumption = (delivery: ResumptionDelivery | undefined): void => {
  installed = delivery
}

export const installedResumption = (): ResumptionDelivery | undefined => installed
