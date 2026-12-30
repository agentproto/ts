/**
 * Which kind of browser is reading the page: a phone or tablet (we say
 * "open the link on this device") or a computer browser (we say "in this
 * browser"). Kept free of DOM-only imports so both kinds are unit-testable
 * under node.
 */

export type DeviceKind = "phone" | "computer"

export interface DeviceEnv {
  userAgent: string
  /** `navigator.maxTouchPoints`, to catch iPadOS's desktop Mac user agent. */
  maxTouchPoints?: number
}

export function isPhoneOrTablet(env: DeviceEnv): boolean {
  const ua = env.userAgent
  if (/iPad|iPhone|iPod|Android|Mobile|Tablet/i.test(ua)) return true
  // iPadOS 13+ reports a Macintosh user agent; the touch points give it away.
  return /Macintosh/i.test(ua) && (env.maxTouchPoints ?? 0) > 1
}

/** `isPhoneOrTablet` against the page's real `navigator`. */
export function currentDeviceKind(): DeviceKind {
  if (typeof navigator === "undefined") return "computer"
  const nav = navigator as { userAgent?: string; maxTouchPoints?: number }
  return isPhoneOrTablet({ userAgent: nav.userAgent ?? "", maxTouchPoints: nav.maxTouchPoints }) ? "phone" : "computer"
}
