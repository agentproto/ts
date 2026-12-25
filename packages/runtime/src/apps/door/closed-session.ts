import { appSessionOf } from "../session-refusals/lookup.js"

/**
 * Whether `sessionId` is the session of an app and its gateway has `apps.door` on. The daemon then looks up no pull request, workflow
 * run or git status for that session. To be asked before each such lookup, also outside a call: a turn that ends, a checkpoint.
 */
export const isClosedSession = (sessionId: string | undefined): boolean => appSessionOf(sessionId)?.source?.doorOn?.() === true
