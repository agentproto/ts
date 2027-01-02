/**
 * Giving a person the right to speak to an agent, and taking it away: the act
 * itself, and the one thing this version accepts as the owner's yes.
 *
 * Today the owner types "yes" at a real terminal (`agentproto access speak`).
 * The act is a plain value (`SpeakCard`) naming the person, the agent and the
 * right, so a request can carry it and show exactly that; applying it needs an
 * `OwnerConsent`, and `ownerConsent()` is the only producer of one: it mints
 * when `notTheOperator()` finds nothing — no session id, not a process a daemon
 * started, a terminal, this machine's operator credential — and the exact word
 * "yes" was typed for that card. When a card can be answered from elsewhere, a
 * remote yes mints the same value and nothing else moves.
 *
 * The card carries no function, and `writeSpeak()` copies it once before
 * checking it: what is verified is what is written. The writer still refuses a
 * card older than the file, since the copy names the registry it was planned on.
 */

import { createHash, randomBytes } from "node:crypto"
import { decide } from "./decide.js"
import type { AccessRegistry, Binding, Person } from "./format.js"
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

/** Whether a line has an end, and it has passed: it says nothing any more. */
const ended = (b: Binding, now: Date): boolean =>
  b.until !== null && b.until !== undefined && !Number.isNaN(Date.parse(b.until)) && now.getTime() >= Date.parse(b.until)

/** The lines through which this person already speaks to this agent, and no other. */
const speakingLines = (registry: AccessRegistry, person: string, path: string) =>
  registry.bindings.filter(
    b => b.who === `user://${person}` && (b.effect ?? "allow") === "allow" && (b.permissions ?? []).includes(SPEAK_PERMISSION) && b.on === path,
  )

/**
 * An allow of this person above the agent whose scope holds it (a role on
 * `host`, say): the line that makes them reach the agent without one of their own.
 */
const coveringLine = (registry: AccessRegistry, person: string, path: string, now: Date): Binding | undefined =>
  registry.bindings.find(
    b =>
      b.who === `user://${person}` &&
      (b.effect ?? "allow") === "allow" &&
      b.on !== path &&
      path.startsWith(`${b.on}/`) &&
      !ended(b, now),
  )

/** The line a grant adds. */
const lineOf = (card: SpeakCard): Binding => {
  const [id] = card.bindingIds
  if (id === undefined) throw new AccessWriteError("refused", "this card adds no line")
  return {
    id,
    who: `user://${card.person}`,
    role: null,
    permissions: [card.permission],
    on: card.path,
    effect: "allow",
    until: null,
    when: null,
    given_by: card.givenBy,
    given_at: card.givenAt,
    origin: "manual",
  }
}

/**
 * What the decision says of this person on this agent, the new line included.
 * `undefined` when no active account of theirs can be asked.
 */
const afterGrant = (registry: AccessRegistry, person: Person, path: string, now: Date, added: Binding) => {
  const account = person.identities.find(i => i.state === "active")
  if (account === undefined) return undefined
  return decide({
    registry: { state: "ok", registry: { ...registry, bindings: [...registry.bindings, added] }, warnings: [] },
    identity: { provider: account.provider, subject: account.subject },
    permission: SPEAK_PERMISSION,
    resource: path,
    context: { now },
    agent: null,
  })
}

/** The act as it would be written, or why it cannot be: nothing is written here. */
export function speakCard(registry: AccessRegistry, request: SpeakPlanRequest): SpeakPlan {
  const now = request.now ?? new Date()
  const path = speakPath(request.agent)
  if (path === undefined) return { refused: "the agent is not an agent id: one name, no separator, no percent escape" }
  const person = registry.persons.find(p => p.id === request.person)
  if (person === undefined) return { refused: `no person "${request.person}" is on record` }
  const lines = speakingLines(registry, person.id, path)
  if (request.act === "grant") {
    if (person.state === "disabled") return { refused: `person "${person.id}" is disabled: a disabled person holds nothing, so there is nothing to give` }
    // A line that has ended says nothing: another one is due, not a refusal.
    const speaking = lines.filter(b => !ended(b, now))
    const [first] = speaking
    if (first !== undefined) return { refused: `person "${person.id}" already speaks to that agent: binding ${first.id} says it` }
    const card: SpeakCard = {
      act: "grant",
      person: person.id,
      personName: person.name,
      agent: request.agent,
      permission: SPEAK_PERMISSION,
      path,
      bindingIds: [request.bindingId ?? newBindingId()],
      givenBy: request.givenBy,
      givenAt: now.toISOString(),
      shown: accessRegistryDigest(registry),
    }
    // A deny that swallows the new line makes the yes an act with no effect: said before, never after.
    const verdict = afterGrant(registry, person, path, now, lineOf(card))
    if (verdict !== undefined && (verdict.reason === "denied-by-binding" || verdict.reason === "denied-unevaluated")) {
      const denied = verdict.bindingId === undefined ? "a deny applies to it" : `binding ${verdict.bindingId} denies person "${person.id}" this agent`
      return {
        refused: `${denied}: an allow here would change nothing. Lift that binding first (agentproto access remove ${verdict.bindingId ?? "<binding id>"})`,
      }
    }
    return { card }
  }
  if (lines.length === 0) {
    const above = coveringLine(registry, person.id, path, now)
    return {
      refused:
        above === undefined
          ? `nothing to take away: no line of person "${person.id}" gives it this agent`
          : `nothing to take away: person "${person.id}" reaches this agent through binding ${above.id}, and this command only takes away a line on the agent itself`,
    }
  }
  return {
    card: {
      act: "revoke",
      person: person.id,
      personName: person.name,
      agent: request.agent,
      permission: SPEAK_PERMISSION,
      path,
      bindingIds: lines.map(b => b.id),
      givenBy: request.givenBy,
      givenAt: now.toISOString(),
      shown: accessRegistryDigest(registry),
    },
  }
}

/** Names one card: every field a yes is given for, the name shown and the giver included. */
export const speakCardId = (card: SpeakCard): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        card.act,
        card.person,
        card.personName,
        card.agent,
        card.permission,
        card.path,
        card.bindingIds,
        card.givenBy,
        card.givenAt,
        card.shown,
      ]),
    )
    .digest("hex")

const changeFor =
  (card: SpeakCard): RegistryChange =>
  current => {
    if (card.act === "revoke") return { ...current, bindings: current.bindings.filter(b => !card.bindingIds.includes(b.id)) }
    const line = lineOf(card)
    if (current.bindings.some(b => b.id === line.id)) throw new AccessWriteError("refused", `binding ${line.id} is already there`)
    return { ...current, bindings: [...current.bindings, line] }
  }

/**
 * What the operator acts under: the four things `agentproto access` reads before
 * it asks anything. Nothing here reads the environment itself, so a caller says
 * what it saw.
 */
export interface TerminalProof {
  /** `AGENTPROTO_SESSION_ID`: set inside a session the daemon launched. */
  sessionId: string
  /** `startedByDaemon()`: this process carries a daemon's pid. */
  daemon: boolean
  /** Both input and output are a terminal. */
  interactive: boolean
  /** `operatorCredentialState()`. */
  credential: string
}

/** Why this caller cannot be the operator, if so. */
export function notTheOperator(proof: TerminalProof): string | undefined {
  if (proof.sessionId !== "" || proof.daemon) return "this command is for the operator and is refused inside an agent session. Run it from your own terminal."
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
 * A yes on one card: minted when `notTheOperator()` finds nothing and the word
 * typed was exactly "yes". Returns the refusal rather than throwing, so a caller
 * that gets no yes has nothing to write with.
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
 * given for another card, and a card older than the file.
 *
 * The card is copied and frozen once, before the yes is checked, and the change
 * is built from that copy: what was verified is what is written, whatever the
 * object handed in does afterwards.
 */
export async function writeSpeak(
  access: LockedAccess,
  card: SpeakCard,
  consent: OwnerConsent,
  options: WriteSpeakOptions = {},
): Promise<AccessWritten> {
  const frozen: SpeakCard = Object.freeze({ ...card, bindingIds: Object.freeze([...card.bindingIds]) })
  if (!isOwnerConsent(consent, frozen)) throw new AccessWriteError("refused", "this yes was given for another act: nothing was written")
  const act = {
    act: `speak-${frozen.act}`,
    via: options.via ?? "machine",
    ...(options.now === undefined ? {} : { now: options.now }),
  }
  return access.write(changeFor(frozen), act, {
    shown: frozen.shown,
    ...(options.acceptDrift === undefined ? {} : { acceptDrift: options.acceptDrift }),
  })
}
