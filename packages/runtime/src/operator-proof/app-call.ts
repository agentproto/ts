/**
 * A call an app's page makes through the app tool door. The page asks, so it is
 * never the operator's own act, whatever proof carries the request.
 */

import { AsyncLocalStorage } from "node:async_hooks"

const storage = new AsyncLocalStorage<true>()

/** Run `fn` as a call made by an app's page. */
export const asAppCall = <T>(fn: () => T): T => storage.run(true, fn)

export const inAppCall = (): boolean => storage.getStore() === true
