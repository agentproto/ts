/**
 * Optional redirection of session tells to a declared principal agent.
 *
 * With `reach.tells.principal` unset, nothing here runs and `reach_send`
 * walks the owner route as before. With it set (a session id, or
 * `label:<operatorLabel>`), a tell made by any OTHER session is not sent to
 * the owner: it is delivered to that session as a daemon-attested message,
 * and the principal decides what the owner reads. A tell from the principal
 * itself, or from the host, still goes to the owner route.
 *
 * Nothing is lost silently: when the principal cannot be resolved or reached,
 * the caller gets an explicit error naming why, and the tell is not sent to
 * the owner behind the principal's back.
 */

import { createSessionMessage } from "../messaging/session-message.js"
import { isLiveRecipient } from "../messaging/message-tools.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { ReachTellInput } from "./tell.js"

export type TellRedirectOutcome =
  | { redirected: true; to: string; messageId: string }
  | { redirected: false; reason: string }

/** `undefined`: this tell is not redirected, use the owner route. */
export type TellRedirect = (input: ReachTellInput) => Promise<TellRedirectOutcome | undefined>

export interface PrincipalRedirectOptions {
  /** `reach.tells.principal`, read at send time. */
  principal: () => Promise<string | undefined> | string | undefined
  registry: Pick<SessionsRegistry, "get" | "list" | "sendMessage">
}

/** Resolve an address to one live session id, or say why not. */
export function resolvePrincipal(
  registry: Pick<SessionsRegistry, "get" | "list">,
  address: string,
): { id: string } | { reason: string } {
  if (address.startsWith("label:")) {
    const label = address.slice("label:".length)
    const live = registry.list().filter(d => d.operatorLabel === label && isLiveRecipient(d))
    if (live.length === 0) return { reason: `no live session carries the operator label "${label}"` }
    if (live.length > 1) return { reason: `${live.length} live sessions carry the operator label "${label}"` }
    return { id: live[0]!.id }
  }
  const d = registry.get(address)
  if (!d) return { reason: `session "${address}" does not exist` }
  if (!isLiveRecipient(d)) return { reason: `session "${address}" is not live` }
  return { id: d.id }
}

export function renderRedirectedTell(input: ReachTellInput): string {
  const who = input.source.label ?? input.source.sessionId ?? "a session"
  const links = (input.links ?? []).map(l => `${l.label ?? l.url}: ${l.url}`)
  return [
    `Tell for the owner, sent by ${who} through reach_send and handed to you instead of the owner. ` +
      "Decide what the owner should read; nothing was sent to them.",
    "",
    input.summary,
    ...links,
  ].join("\n")
}

export function createPrincipalRedirect(opts: PrincipalRedirectOptions): TellRedirect {
  return async input => {
    const address = (await opts.principal())?.trim()
    if (!address) return undefined
    const caller = input.source.sessionId
    if (!caller) return undefined
    const target = resolvePrincipal(opts.registry, address)
    if ("reason" in target) {
      return { redirected: false, reason: target.reason }
    }
    if (target.id === caller) return undefined
    try {
      const msg = createSessionMessage({
        to: target.id,
        from: { relation: "system" },
        text: renderRedirectedTell(input),
        kind: "notice",
        urgency: "next-turn",
      })
      await opts.registry.sendMessage(msg, { source: "reach-tell" })
      return { redirected: true, to: target.id, messageId: msg.id }
    } catch (err) {
      return { redirected: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }
}
