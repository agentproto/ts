/** The request that asks the owner to let one browser key act for one app, for a bounded time. */
export const APP_DEVICE_GRANT_KIND = "app_device_grant"

/** What came of the owner's yes: written next to the decision. */
export interface DeviceGrantOutcome {
  granted: boolean
  /** The public id of the grant written, when one was. */
  grantId?: string
  /** Why nothing was written: `not_opened_by_daemon`, `too_many_grants`, `unwritable`, `unreadable`, `apply_failed`. */
  reason?: string
}
