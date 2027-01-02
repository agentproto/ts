/**
 * Giving a person the right to speak to an agent, and taking it away: the act
 * itself, and the one thing this version accepts as the owner's yes.
 *
 * Today the owner types "yes" at a real terminal (`agentproto access speak`).
 * That stays the only way in. The second way is prepared, not enabled: an act is
 * a plain value (`SpeakCard`) naming the person, the agent and the right, so a
 * request can carry it and show exactly that; applying it needs an
 * `OwnerConsent`, and `ownerConsent()` mints one only for the operator at this
 * machine — no agent session, a real terminal, this machine's credential — after
 * "yes" was typed on that act. No other producer of a consent exists here, so an
 * agent, a session or a text can neither write nor approve. When a card can be
 * answered from elsewhere, a remote yes mints the same value and nothing else
 * moves.
 *
 * The card carries no function: what is shown is what is written. `writeSpeak()`
 * rebuilds the change from the card under the registry's lock, and the writer
 * refuses it if the registry is no longer the one the card was planned on.
 */

import { createHash, randomBytes } from "node:crypto"
import type { AccessRegistry } from "./format.js"
import {
  accessRegistryDigest,
  AccessWriteError,
  type AcceptedDrift,
  type AccessWritten,
  type LockedAccess,
  type RegistryChange,
} from "./write.js"
import { SPEAK_PERMISSION, speakPath } from "./speak.js"

export const SPEAK_ACTS = ["grant", "revoke"] as const
export type SpeakAct = (typeof SPEAK_ACTS)[number]

/**
 * What a yes would do, exactly: the person, the agent, the right. A displayed
 * name is carried for the person reading it and decides nothing.
 */
export interface SpeakCard {
  act: SpeakAct
  /** The opaque id of the person. */
  person: string
  /** Shown only. */
  personName: string
  agent: string
  permission: string
  /** The resource of the agent: `speakPath(agent)`. */
  path: string
  /** The lines the act adds (one, for a grant) or removes. */
  bindingIds: readonly string[]
  givenBy: string
  givenAt: string
  /** The registry the card was planned on: the writer refuses a card older than the file. */
  shown: string
}

export interface SpeakPlanRequest {
  act: SpeakAct
  person: string
  agent: string
  /** Who gives it: the owner, written as `given_by`. */
  givenBy: string
  /** The id of the line a grant adds; generated when omitted. */
  bindingId?: string
  now?: Date
}

export type SpeakPlan = { card: SpeakCard } | { refused: string }

const newBindingId = (): string => `bnd_${randomBytes(6).toString("hex")}`

/** The lines through which this person already speaks to this agent, and no other. */
const speakingLines = (registry: AccessRegistry, person: string, path: string) =>
  registry.bindings.filter(
    b => b.who === `user://${person}` && (b.effect ?? "allow") === "allow" && (b.permissions ?? []).includes(SPEAK_PERMISSION) && b.on === path,
  )

/** The act as it would be written, or why it cannot be: nothing is written here. */
export function speakCard(registry: AccessRegistry, request: SpeakPlanRequest): SpeakPlan {
  const now = request.now ?? new Date()
  const path = speakPath(request.agent)
  if (path === undefined) return { refused: "the agent is not an agent id: one name, no separator, no percent escape" }
  const person = registry.persons.find(p => p.id === request.person)
  if (person === undefined) return { refused: `no person "${request.person}" is on record` }
  const held = speakingLines(registry, person.id, path)
  if (request.act === "grant") {
    if (person.state === "disabled") return { refused: `person "${person.id}" is disabled: a disabled person holds nothing, so there is nothing to give` }
    const [first] = held
    if (first !== undefined) return { refused: `person "${person.id}" already speaks to that agent: binding ${first.id} says it` }
    const bindingIds = [request.bindingId ?? newBindingId()]
    return {
      card: {
        act: "grant",
        person: person.id,
        personName: person.name,
        agent: request.agent,
        permission: SPEAK_PERMISSION,
        path,
        bindingIds,
        givenBy: request.givenBy,
        givenAt: now.toISOString(),
        shown: accessRegistryDigest(registry),
      },
    }
  }
  if (held.length === 0) return { refused: `nothing to take away: person "${person.id}" does not speak to that agent` }
  return {
    card: {
      act: "revoke",
      person: person.id,
      personName: person.name,
      agent: request.agent,
      permission: SPEAK_PERMISSION,
      path,
      bindingIds: held.map(b => b.id),
      givenBy: request.givenBy,
      givenAt: now.toISOString(),
      shown: accessRegistryDigest(registry),
    },
  }
}

/** Names one card: what a yes was given for. */
export const speakCardId = (card: SpeakCard): string =>
  createHash("sha256")
    .update(JSON.stringify([card.act, card.person, card.agent, card.permission, card.path, card.bindingIds, card.shown]))
    .digest("hex")

const changeFor =
  (card: SpeakCard): RegistryChange =>
  current => {
    if (card.act === "revoke") return { ...current, bindings: current.bindings.filter(b => !card.bindingIds.includes(b.id)) }
    const [id] = card.bindingIds
    if (id === undefined) throw new AccessWriteError("refused", "this card adds no line")
    if (current.bindings.some(b => b.id === id)) throw new AccessWriteError("refused", `binding ${id} is already there`)
    return {
      ...current,
      bindings: [
        ...current.bindings,
        {
          id,
          who: `user://${card.person}`,
          role: null,
          permissions: [card.permission],
          on: card.path,
          effect: "allow" as const,
          until: null,
          when: null,
          given_by: card.givenBy,
          given_at: card.givenAt,
          origin: "manual" as const,
        },
      ],
    }
  }

/**
 * What the operator acts under: the three things `agentproto access` checks
 * before it asks anything. Nothing here reads the environment itself.
 */
export interface TerminalProof {
  /** `AGENTPROTO_SESSION_ID`: set inside an agent session, so never the operator. */
  sessionId: string
  /** Both input and output are a terminal. */
  interactive: boolean
  /** `operatorCredentialState()`. */
  credential: string
}

/** Why this caller cannot be the operator, if so. */
export function notTheOperator(proof: TerminalProof): string | undefined {
  if (proof.sessionId !== "") return "this command is for the operator and is refused inside an agent session. Run it from your own terminal."
  if (!proof.interactive) return "this command needs a real terminal: it asks you at the keyboard, and reads nothing from a pipe or a file."
  if (proof.credential !== "valid") return "this machine has no valid operator credential. See `agentproto operator-credential status`."
  return undefined
}

declare const OWNER_YES: unique symbol

/** Minted by `ownerConsent()` only, for the one card it names. */
export type OwnerConsent = Readonly<{ card: string }> & { readonly [OWNER_YES]: true }

const MINTED = new WeakSet<object>()

/** Whether `consent` was minted here, rather than built to look like one. */
export function isOwnerConsent(consent: unknown, card: SpeakCard): consent is OwnerConsent {
  return typeof consent === "object" && consent !== null && MINTED.has(consent) && (consent as OwnerConsent).card === speakCardId(card)
}

/**
 * The owner's yes: the operator at this machine, on this act, after "yes" was
 * typed. Returns the refusal rather than throwing, so no caller can turn a
 * missing yes into a write.
 */
export function ownerConsent(proof: TerminalProof, typed: string, card: SpeakCard): { consent: OwnerConsent } | { refused: string } {
  const why = notTheOperator(proof)
  if (why !== undefined) return { refused: why }
  if (typed.trim() !== "yes") return { refused: "nothing was changed." }
  const consent = Object.freeze({ card: speakCardId(card) }) as OwnerConsent
  MINTED.add(consent)
  return { consent }
}

export interface WriteSpeakOptions {
  /** The way in, for the journal. */
  via?: string
  /** The drift the person was shown, when they said to go on from the file. */
  acceptDrift?: AcceptedDrift
  now?: Date
}

/**
 * Writes the act the card names, on the registry as it is now. Refuses a yes
 * given for another act, and a card older than the file.
 */
export async function writeSpeak(
  access: LockedAccess,
  card: SpeakCard,
  consent: OwnerConsent,
  options: WriteSpeakOptions = {},
): Promise<AccessWritten> {
  if (!isOwnerConsent(consent, card)) throw new AccessWriteError("refused", "this yes was given for another act: nothing was written")
  const act = {
    act: `speak-${card.act}`,
    via: options.via ?? "machine",
    ...(options.now === undefined ? {} : { now: options.now }),
  }
  return access.write(changeFor(card), act, {
    shown: card.shown,
    ...(options.acceptDrift === undefined ? {} : { acceptDrift: options.acceptDrift }),
  })
}
