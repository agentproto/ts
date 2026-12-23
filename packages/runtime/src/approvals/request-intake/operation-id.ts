/**
 * The `operationId` of a call: created by the daemon when the call enters it,
 * handed to every later check of that call, written on the request the call
 * opens. A caller never chooses it (`caller-fields.ts` refuses the field).
 */

import { randomUUID } from "node:crypto"

export function newOperationId(): string {
  return `op_${randomUUID().replace(/-/g, "")}`
}
