/**
 * The app a request is addressed to, as the edge (`http/edge.ts`) decided it: set only for a request it let through on
 * the app's own host, from a direct loopback connection. A device token is judged against this app and no other: one
 * issued for another app, or sent to any other host or route, is refused.
 */

import type { IncomingMessage } from "node:http"

const appOf = new WeakMap<IncomingMessage, string>()

export function markRequestApp(req: IncomingMessage, appId: string): void {
  appOf.set(req, appId)
}

/** The app of the own host this request was let through to, or undefined. */
export const requestAppOf = (req: IncomingMessage): string | undefined => appOf.get(req)
