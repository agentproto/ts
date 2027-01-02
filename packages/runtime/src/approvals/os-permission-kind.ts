/**
 * The approval kind of a macOS privacy denial shown to the owner
 * (`host/os-denials/card.ts`). It is reserved: its text is the daemon's, and a
 * decision on it has an effect on the host, so a request of this kind opens
 * only with a mark that daemon code mints. A model-written request (the
 * approval tool, `POST /approvals`) cannot carry one: a mark is an instance of
 * a class of this module, which no JSON value can be.
 */

import { ApprovalError } from "./types.js"

export const OS_PERMISSION_KIND = "os-permission"

const minted = new WeakSet<object>()

class OsPermissionMarkImpl {
  constructor() {
    minted.add(this)
    Object.freeze(this)
  }
}

export type OsPermissionMark = OsPermissionMarkImpl

export const mintOsPermissionMark = (): OsPermissionMark => new OsPermissionMarkImpl()

const holds = (value: unknown): boolean => typeof value === "object" && value !== null && minted.has(value)

export function assertMayOpenOsPermission(input: { kind: string; osPermissionMark?: OsPermissionMark }): void {
  if (input.kind === OS_PERMISSION_KIND && !holds(input.osPermissionMark)) {
    throw new ApprovalError("field_not_allowed", `the kind "${OS_PERMISSION_KIND}" is reserved to the daemon`)
  }
}
