/**
 * The proof an answering act is judged on. The daemon's own calls (a scheduled
 * job, a routine, a resumed run) come from no request and carry none: nobody is
 * there to answer for the owner, so they count as anonymous.
 */

import { isInProcessDispatch } from "../tools/guarded-call/in-process-tools.js"
import type { CallerProof } from "./caller.js"
import { currentCallerProof } from "./context.js"

export const answeringProof = (): CallerProof | undefined =>
  currentCallerProof() ?? (isInProcessDispatch() ? { kind: "anonymous" } : undefined)
