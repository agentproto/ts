/**
 * Who an imported tool is judged for when the call does not come from a session or the operator: the owner opening's key
 * (`unidentifiedCaller`), or a scoped link token. A link-session token obtained with an owner key (the owner opening's session link) is a phone
 * call like the key itself, so a tool of its `ui.toolScope` that happens to be an `imported:` id must reach the imported-call guard with the same
 * identity, `owner-opening:<account>`: what would ask a human is refused, a `bypass` line never applies and `x-client-resolve` is not used.
 * Today no `toolScope` names an imported tool; this keeps one that does from passing as the owner at the machine.
 */

import type { AppLinkScope } from "./tools.js"

/** The subject to hand the imported-call guard, or undefined for a call that is the operator's or a session's. */
export function importedCallSubject(unidentifiedCaller: string | undefined, linkScope: Pick<AppLinkScope, "claims"> | undefined): string | undefined {
  if (unidentifiedCaller !== undefined) return unidentifiedCaller
  if (linkScope === undefined) return undefined
  return `owner-opening:${linkScope.claims.telegramUserId ?? "link-session"}`
}
