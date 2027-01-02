/**
 * inbound-router — shared routing decision for inbound agentpush messages,
 * used by both the poll loop (`inbound-watcher.ts`) and the push ingress
 * (`POST /inbound` in `http-server.ts`).
 *
 * Given a mode and an optional session binding, decides whether to:
 *   - spawn a brand-new agent (today's poll-loop behavior),
 *   - route the message as a user turn into an already-bound live session,
 *   - resurrect a dead bound session and then route into it, or
 *   - skip (no binding, routing-only mode).
 */

import { plainPrompt } from "./plain-text.js"
import { PERSON_INBOUND_PROVIDERS } from "./inbound-adapters.js"
import type { TransmitterBindingStore } from "./transmitter-bindings.js"
import { SessionRetiredError } from "../sessions/contract.js"

export type InboundRouteMode = "spawn" | "route" | "route-or-spawn"

export interface InboundMessage {
  alias: string
  source: string
  contactRef: string
  /** Rendered user-turn text. */
  text: string
  /** Set by an in-process caller whose `text` mixes its own template with
   *  contact values it has already made plain. Never read from a request. */
  alreadyPlain?: true
  /** Human-readable name of the sender, when the ingress knows one.
   *  Present => the routed turn is prefixed so the agent can tell senders
   *  apart. Absent => the text is enqueued exactly as before. */
  displayName?: string
  /** The surface the message came in on (`telegram`, `whatsapp`, `email`).
   *  Distinct from `source`, which is a routing key, not something to show
   *  an agent. */
  surface?: string
  /** Raw agentpush events, forwarded to the spawn fallback template. */
  messages?: unknown[]
}

/** `source` of a routed inbound message: the channel's name when a person writes through it. Never the routing key. */
const inboundSource = (surface: string | undefined): string => {
  if (!surface) return "inbound"
  return (PERSON_INBOUND_PROVIDERS as readonly string[]).includes(surface) ? surface : `inbound:${surface}`
}

/** Deliver `text` as a new user turn on a live session. Same shape as
 *  `SessionsRegistry.enqueuePrompt` (sessions.ts) — the daemon wires that
 *  method in directly. */
// Return is ignored (the router only awaits admission) — `Promise<unknown>`
// so the full `SessionsRegistry.enqueuePrompt` (now resolving an
// `EnqueuePromptResult`) satisfies this structural slice.
export type InboundEnqueuePrompt = (
  sessionId: string,
  text: string,
  opts?: { interrupt?: boolean; queue?: boolean; source?: string },
) => Promise<unknown> | void

/** Whether `sessionId` is currently live enough to route into without a
 *  restart first. */
export type InboundIsSessionAlive = (sessionId: string) => boolean

/** Resurrect a dead session in place. Returns the (possibly new) live
 *  session id. */
export type InboundRestartSession = (sessionId: string) => Promise<string>

/** Spawn-fallback for an unbound contact — today's poll-loop behavior. */
export type InboundSpawnForContact = (msg: InboundMessage) => Promise<void>

/** Diagnostic sink for routing decisions (e.g. a missing spawn fallback). */
export type InboundRouterLog = (msg: string) => void

export interface InboundRouterDeps {
  bindings: TransmitterBindingStore
  enqueuePrompt: InboundEnqueuePrompt
  isSessionAlive: InboundIsSessionAlive
  restartSession: InboundRestartSession
  spawnForContact?: InboundSpawnForContact
  log?: InboundRouterLog
}

export type InboundRouteAction = "routed" | "spawned" | "restarted-routed" | "skipped"

/**
 * The text a bound session actually receives.
 *
 * Attribution is OPT-IN, by the presence of `displayName`/`surface`: a
 * one-to-one binding (the original transmitter case) must keep receiving the
 * sender's words verbatim, with nothing prepended. A caller that knows who is
 * speaking opts in by passing a name, and the agent then sees a stable
 * `[Name · surface]` prefix it can use to address its answer.
 */
export function attributeInboundText(msg: InboundMessage): string {
  // Present-but-blank means the caller has no identity to offer — treat it
  // as absent so we never emit a useless `[ · ]` prefix.
  const displayName = typeof msg.displayName === "string" && msg.displayName.trim() !== ""
    ? msg.displayName
    : undefined
  const surface = typeof msg.surface === "string" && msg.surface.trim() !== ""
    ? msg.surface
    : undefined

  if (!displayName && !surface) return msg.text
  if (!surface) return `[${displayName}] ${msg.text}`
  const name = displayName ?? msg.contactRef
  return `[${name} · ${surface}] ${msg.text}`
}

export async function routeInboundMessage(
  deps: InboundRouterDeps,
  msg: InboundMessage,
  mode: InboundRouteMode,
): Promise<{ action: InboundRouteAction; sessionId?: string }> {
  const log = deps.log ?? ((): void => {})

  const trySpawn = async (): Promise<{ action: InboundRouteAction }> => {
    if (!deps.spawnForContact) {
      log(
        `[inbound-router] mode "${mode}" has no spawnForContact configured — ` +
          `skipping ${msg.alias}:${msg.source}:${msg.contactRef}`,
      )
      return { action: "skipped" }
    }
    await deps.spawnForContact(msg)
    return { action: "spawned" }
  }

  if (mode === "spawn") {
    return trySpawn()
  }

  const binding = deps.bindings.get(msg.alias, msg.source, msg.contactRef)

  if (!binding) {
    if (mode === "route-or-spawn") return trySpawn()
    return { action: "skipped" }
  }

  const routeInto = async (sessionId: string): Promise<{ action: InboundRouteAction; sessionId: string }> => {
    // Queue when the session is mid-turn instead of rejecting — an
    // inbound message must never be dropped just because the bound
    // session is still working on its previous turn.
    const text = attributeInboundText(msg)
    await deps.enqueuePrompt(sessionId, msg.alreadyPlain ? text : plainPrompt(text), { queue: true, source: inboundSource(msg.surface) })
    deps.bindings.upsert({
      alias: binding.alias,
      source: binding.source,
      contactRef: binding.contactRef,
      sessionId,
      mode: binding.mode,
      provider: binding.provider,
    })
    return { action: sessionId === binding.sessionId ? "routed" : "restarted-routed", sessionId }
  }

  if (deps.isSessionAlive(binding.sessionId)) {
    return routeInto(binding.sessionId)
  }

  let restartedSessionId: string
  try {
    restartedSessionId = await deps.restartSession(binding.sessionId)
  } catch (err) {
    if (err instanceof SessionRetiredError) {
      // The bound session is retired and cannot be revived (archived, or its
      // whole `continuedTo` chain is retired): park the message rather than
      // resurrecting a zombie under a new id.
      log(
        `[inbound-router] bound session ${binding.sessionId} is retired (${err.code}` +
          `${err.continuedTo ? `, continued as ${err.continuedTo}` : ""}) — parking ` +
          `${msg.alias}:${msg.source}:${msg.contactRef}`,
      )
      return { action: "skipped" }
    }
    throw err
  }
  return routeInto(restartedSessionId)
}
