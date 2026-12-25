/**
 * The daemon's one device-grant service, as the request layer sees it: what a token stands for, and nothing else. Kept
 * apart from `service.ts` so that the caller-proof code (`operator-proof/request.ts`) imports no approvals code.
 */

/** The header a page sends its short device token in. */
export const APP_DEVICE_HEADER = "x-agentproto-app-device"

export interface DeviceTokenVerifier {
  /** What a token stands for right now, or undefined. Re-reads the grant on every call. */
  verifyToken(token: string): { appId: string; deviceId: string; grantId: string } | undefined
  /** A request carried a device token that is not usable here: written in the journal. */
  noteTokenRefused(appId: string | undefined, reason?: string): void
}

let shared: DeviceTokenVerifier | undefined

/** The daemon's service, or undefined when it is not wired (no token is then valid, and the routes answer 503). */
export const sharedDeviceGrants = (): DeviceTokenVerifier | undefined => shared

/** Install (or remove, with undefined) the daemon's service. Returns a function that puts back the previous one. */
export function installDeviceGrants(service: DeviceTokenVerifier | undefined): () => void {
  const before = shared
  shared = service
  return () => {
    shared = before
  }
}
