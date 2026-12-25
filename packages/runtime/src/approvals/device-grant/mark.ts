/**
 * The mark of a device-grant request the daemon opened itself. Only the device-grant service (`apps/device-grant/service.ts`)
 * mints it, with the one function that writes the grant after the owner's yes. It is a value in memory, not a field a
 * caller can send: JSON carries no instance of this class, so `approval_request` and `POST /approvals` can never open the
 * kind `app_device_grant` (the engine refuses it without the mark, like `rules_change`). Deliberately NOT re-exported by
 * `index.ts`.
 */

import type { ApprovalRecord } from "../types.js"
import type { DeviceGrantOutcome } from "./kind.js"

/** Writes the grant an approved request asked for. Called at most once per request. */
export type DeviceGrantApply = (record: ApprovalRecord) => DeviceGrantOutcome

const minted = new WeakMap<object, DeviceGrantApply>()

class DeviceGrantMarkImpl {
  constructor(apply: DeviceGrantApply) {
    minted.set(this, apply)
    Object.freeze(this)
  }
}

export type DeviceGrantMark = DeviceGrantMarkImpl

/** The device-grant service only. */
export const mintDeviceGrantMark = (apply: DeviceGrantApply): DeviceGrantMark => new DeviceGrantMarkImpl(apply)

export const isDeviceGrantMark = (value: unknown): value is DeviceGrantMark => typeof value === "object" && value !== null && minted.has(value)

/** The function a genuine mark carries, or undefined. */
export const applyOfMark = (value: unknown): DeviceGrantApply | undefined => (typeof value === "object" && value !== null ? minted.get(value) : undefined)
