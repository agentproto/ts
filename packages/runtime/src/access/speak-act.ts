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

/** What the act would do, with what the owner has to know before saying yes. */
export type SpeakPlan = { card: SpeakCard; note?: string } | { refused: string }

const newBindingId = (): string => `bnd_${randomBytes(6).toString("hex")}`

/** Whether a line has an end, and it has passed: it says nothing any more. */
const ended = (b: Binding, now: Date): boolean =>
  b.until !== null && b.until !== undefined && !Number.isNaN(Date.parse(b.until)) && now.getTime() >= Date.parse(b.until)

/** The lines through which this person already speaks to this agent, and no other. */
const speakingLines = (registry: AccessRegistry, person: string, path: string) =>
  registry.bindings.filter(
    b => b.who === `user://${person}` && (b.effect ?? "allow") === "allow" && (b.permissions ?? []).includes(SPEAK_PERMISSION) && b.on === path,
  )

/** One line, said plainly: the right it carries and where it applies. */
const lineWords = (line: Binding): string => `binding ${line.id} (${line.role ?? (line.permissions ?? []).join(",")} on ${line.on})`

/** What the line the decision named says, when it is still on record. */
const decidedLine = (registry: AccessRegistry, decision: { bindingId?: string } | undefined): Binding | undefined => {
  const id = decision?.bindingId
  return id === undefined ? undefined : registry.bindings.find(b => b.id === id)
}

/** The person as they would be with every account active: what the right would be on reactivation. */
const asIfActive = (registry: AccessRegistry, person: Person): { registry: AccessRegistry; person: Person } => {
  const active: Person = { ...person, state: "active", identities: person.identities.map(i => ({ ...i, state: "active" as const })) }
  return { registry: { ...registry, persons: registry.persons.map(p => (p.id === person.id ? active : p)) }, person: active }
}

/**
 * Whether this person still reaches the agent once `removed` is taken away, and
 * through which line: the decision itself, on each account of theirs that holds.
 * `undefined` when it says no, or when no active account of theirs can be asked.
 */
const stillReaching = (
  registry: AccessRegistry,
  person: Person,
  path: string,
  now: Date,
  removed: readonly string[],
): { bindingId?: string } | undefined => {
  const accounts = person.identities.filter(i => i.state === "active")
  if (accounts.length === 0) return undefined
  const without = { ...registry, bindings: registry.bindings.filter(b => !removed.includes(b.id)) }
  for (const account of accounts) {
    const decision = decide({
      registry: { state: "ok", registry: without, warnings: [] },
      identity: { provider: account.provider, subject: account.subject },
      permission: SPEAK_PERMISSION,
      resource: path,
      context: { now },
      agent: null,
    })
    if (decision.allow) return { ...(decision.bindingId === undefined ? {} : { bindingId: decision.bindingId }) }
  }
  return undefined
}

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
    const above = decidedLine(registry, stillReaching(registry, person, path, now, []))
    return {
      refused:
        above === undefined
          ? `nothing to take away: no line of person "${person.id}" gives it this agent`
          : `nothing to take away: person "${person.id}" reaches this agent through ${lineWords(above)}, which this command does not change`,
    }
  }
  const card: SpeakCard = {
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
  }
  // A line is only worth taking away if the decision that is left says no without it.
  const left = decidedLine(registry, stillReaching(registry, person, path, now, card.bindingIds))
  if (left !== undefined) {
    return {
      refused:
        `${lineWords(left)} still lets person "${person.id}" reach this agent, so taking the direct line away would change nothing. ` +
        `Remove that one first (agentproto access remove ${left.id}), then run this revoke again`,
    }
  }
  // A suspended account, or a disabled person, says nothing either way: what would come back on reactivation is said, not hidden.
  const onReactivation = asIfActive(registry, person)
  const back = decidedLine(registry, stillReaching(onReactivation.registry, onReactivation.person, path, now, card.bindingIds))
  return {
    card,
    ...(back === undefined
      ? {}
      : {
          note:
            `${lineWords(back)} would give person "${person.id}" this agent again once they are active: ` +
            "this removal closes their way in only while they hold no active account",
        }),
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
  /** `insideDaemonSession()`: this process carries a session id. */
  session: boolean
  /** `startedByDaemon()`: this process carries a daemon's pid. */
  daemon: boolean
  /** Both input and output are a terminal. */
  interactive: boolean
  /** `operatorCredentialState()`. */
  credential: string
}

/** Why this caller cannot be the operator, if so. */
export function notTheOperator(proof: TerminalProof): string | undefined {
  if (proof.session || proof.daemon) return "this command is for the operator and is refused inside an agent session. Run it from your own terminal."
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
