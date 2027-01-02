/**
 * `agentproto access`: the local administration of the access registry (who is a
 * person of this host, through which identities, and what is bound to them).
 *
 * Every command that writes asks for the same four things before it asks anything
 * else: no session id, not a process a daemon started, a real terminal, this
 * machine's operator credential. It then shows the change and writes only what was
 * typed as "yes". No option answers for them. `show`, `explain` and `ask` only read.
 *
 * The rules of what may be written are the writer's (`@agentproto/runtime/access`),
 * not this command's. Everything printed is escaped.
 */

import { randomBytes } from "node:crypto"
import { createInterface } from "node:readline/promises"
import { isDeepStrictEqual, parseArgs } from "node:util"

import {
  AccessWriteError,
  CHANNELS,
  EMPTY_REGISTRY,
  MACHINE_SUBJECT,
  OWNER_ROLE,
  SPEAK_ACTS,
  accessDrift,
  accessJournalPath,
  accessRegistryDigest,
  accessWasWritten,
  explain,
  inspectAccessDrift,
  inspectAccessRepair,
  keepsAnOwner,
  notTheOperator,
  ownerConsent,
  ownsHostForGood,
  planAccessChange,
  previewTelegramDoor,
  readAccessJournal,
  readAccessRegistry,
  readOwnerOpeningSetting,
  readTelegramDoorSwitch,
  speak,
  speakCard,
  telegramDoorSwitch,
  withAccessLock,
  writeSpeak,
  type AcceptedDrift,
  type AccessRegistry,
  type AccessRepairState,
  type AccessWritten,
  type LockedAccess,
  type Binding,
  type DoorState,
  type DoorSwitch,
  type Identity,
  type Person,
  type RegistryChange,
  type RegistryRead,
  type SpeakAct,
  type SpeakCard,
  type TerminalProof,
} from "@agentproto/runtime/access"
import { CONFIG_FILE_PATH, ConfigChangedError, ConfigLockError, ConfigUnreadableError, loadConfigStrict, updateConfig, withConfigLock, type AgentprotoConfig } from "@agentproto/runtime/config"
import { insideDaemonSession, operatorCredentialState, startedByDaemon } from "@agentproto/runtime/operator-credential"

import { escapeUnits, plain } from "../util/plain-text.js"

export const ACCESS_USAGE = `agentproto access — the persons of this host and what they may do

Usage:
  agentproto access init     --telegram-id <digits> [--name <text>] [--door telegram]
  agentproto access door     telegram on|off
  agentproto access show     [--json]
  agentproto access explain  --identity <provider>:<subject> --permission <name> --resource <path> [--json]
  agentproto access bind     --who <principal> --on <resource> (--role <role> | --permissions <a,b>) [options]
  agentproto access deny     --who <principal> --on <resource> (--role <role> | --permissions <a,b>) [options]
  agentproto access remove   <binding id>
  agentproto access identity add|remove|suspend|activate --person <id> --provider <id> --subject <text>
  agentproto access person   add --name <text> --provider <id> --subject <text>
  agentproto access speak    grant|revoke --person <id> --agent <id>
  agentproto access ask      --person <id> --provider <id> --subject <text> --agent <id> [--json]
  agentproto access withdraw --telegram-id <digits>
  agentproto access repair   [--telegram-id <digits>] [--name <text>]

  init      the first time only: the first person, owner of \`host\`, with this machine and the Telegram account given.
            --door telegram turns on the registry check for Telegram in the same confirmation.
  door      turns the Telegram registry check on or off.
  show      the Telegram door, the persons, the bindings, and what this version does not evaluate.
  explain   the answer the decision gives, with its reason and binding.
  bind      gives a role or permissions on a resource. deny takes them away, and wins.
            Options: --until <timestamp>, --channel <ids> or --not-channel <ids>.
  remove    lifts one binding, any deny included.
  person    adds a person of this host, held by the account given, and nothing else.
  speak     lets that person speak to an agent, or takes it away. One line, one agent.
  ask       the answer the client application gets, for one person and one agent: yes or no,
            and whether the records could be read at all.
  withdraw  takes a Telegram account out of the registry and out of apps.ownerOpening.telegramIds.
  repair    when the registry is missing or unusable: restores the last copy if the journal
            vouches for it, else offers a new owner record. Files replaced are kept.
            On a registry that reads but gives no owner this machine, gives it back.

Every command but show, explain and ask refuses to ask anything with a session id set, from a process a daemon
started, without a real terminal, or without this machine's operator credential; it then shows the change and
writes only what was typed as "yes". No option answers for you.
`

export interface AccessDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  /** Whether both input and output are a terminal. */
  interactive(): boolean
  /** Reads one line the person types. */
  ask(question: string): Promise<string>
}

const realDeps = (): AccessDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async question => {
    if (!(await discardTyped(process.stdin))) return ""
    return askLine(question, process.stdin, process.stdout)
  },
})

/**
 * Throws away what was typed before now, so a command pasted with its "yes" does
 * not confirm a change nobody has read. False when the input ended meanwhile, or
 * Ctrl-C or Ctrl-D was typed: nothing is to be asked then.
 */
export async function discardTyped(
  input: NodeJS.ReadableStream & { isTTY?: boolean; readableEnded?: boolean; setRawMode?: (raw: boolean) => unknown },
  waitMs = 100,
): Promise<boolean> {
  if (input.readableEnded) return false
  // A line that is not ended yet can only be read, and so dropped, in raw mode.
  const raw = input.isTTY === true && input.setRawMode !== undefined
  if (raw) input.setRawMode!(true)
  let going = true
  let done!: () => void
  const waited = new Promise<void>(resolve => (done = resolve))
  const timer = setTimeout(done, waitMs)
  const stop = (): void => {
    going = false
    done()
  }
  // In raw mode Ctrl-C and Ctrl-D are bytes like any other: they are looked for.
  const drop = (chunk: unknown): void => {
    if (/[\u0003\u0004]/.test(String(chunk))) stop()
  }
  input.on("data", drop)
  input.on("end", stop)
  input.resume()
  await waited
  clearTimeout(timer)
  input.off("data", drop)
  input.off("end", stop)
  input.pause()
  if (raw) input.setRawMode!(false)
  return going
}

/** One line typed at `input`; an input that ends instead (Ctrl-D) answers nothing. */
export async function askLine(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<string> {
  const rl = createInterface({ input, output })
  try {
    return await new Promise<string>(resolve => {
      rl.once("close", () => resolve(""))
      rl.question(question).then(resolve, () => resolve(""))
    })
  } finally {
    rl.close()
  }
}

/** A wrong command line, or a change that names nothing: said, and nothing written. */
class Refused extends Error {
  constructor(
    message: string,
    readonly exit = 1,
  ) {
    super(message)
  }
}

/**
 * As `plain`, with every mark that sits on another character, format or ignorable
 * character and space other than the plain one written out too: this is read before a "yes".
 */
const visible = (text: string): string => plain(text).replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu, escapeUnits)
const oneLine = (text: string): string => visible(text).replace(/\n/g, "\\n")
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const OPTIONS = {
  "telegram-id": { type: "string" },
  door: { type: "string" },
  name: { type: "string" },
  who: { type: "string" },
  on: { type: "string" },
  role: { type: "string" },
  permissions: { type: "string" },
  until: { type: "string" },
  channel: { type: "string" },
  "not-channel": { type: "string" },
  identity: { type: "string" },
  agent: { type: "string" },
  permission: { type: "string" },
  resource: { type: "string" },
  person: { type: "string" },
  provider: { type: "string" },
  subject: { type: "string" },
  json: { type: "boolean" },
} as const

type Option = keyof typeof OPTIONS
type Values = Partial<Record<Exclude<Option, "json">, string>> & { json?: boolean }

/** `words`: how many arguments that are not options the command takes. */
function parse(args: readonly string[], allowed: readonly Option[], words = 0): { values: Values; positionals: string[] } {
  let parsed: { values: Values; positionals: string[] }
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: OPTIONS }) as typeof parsed
  } catch (err) {
    throw new Refused((err as Error).message, 2)
  }
  const extra = Object.keys(parsed.values).find(name => !allowed.includes(name as Option))
  if (extra !== undefined) throw new Refused(`--${extra} does not go with this command`, 2)
  const word = parsed.positionals[words]
  if (word !== undefined) throw new Refused(`unexpected argument "${word}"`, 2)
  return parsed
}

function required(values: Values, name: Exclude<Option, "json">): string {
  const value = values[name]
  if (value === undefined || value === "") throw new Refused(`--${name} is required`, 2)
  return value
}

function telegramId(values: Values): string {
  const value = required(values, "telegram-id")
  if (!/^[1-9]\d{0,19}$/.test(value)) throw new Refused("--telegram-id is the account's number: digits only, with no leading zero", 2)
  return value
}

// ── what is printed ────────────────────────────────────────────────

function bindingLine(b: Binding): string {
  const what = b.role ?? b.permissions?.join(",") ?? "?"
  const terms = `${b.until ? ` until ${b.until}` : ""}${b.when ? ` when ${JSON.stringify(b.when)}` : ""}`
  return oneLine(`binding ${b.id}: ${b.effect ?? "allow"} ${what} to ${b.who} on ${b.on}${terms}`)
}

/** A name or a subject, quoted so it cannot pass for the words around it, and cut short when long. */
const quoted = (text: string): string => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}… (${text.length} characters)` : text)

const identityLine = (p: Person, i: Identity): string => oneLine(`identity ${i.provider} ${quoted(i.subject)} of ${p.id}: ${i.state}, ${i.origin}`)
const personLine = (p: Person): string => oneLine(`person ${p.id} ${quoted(p.name)}: ${p.state}`)
const roleLine = (r: AccessRegistry["roles"][number]): string => oneLine(`role ${r.id} ${quoted(r.title)} (${r.source}) on ${r.defined_on}: ${r.permissions.join(",")}`)
const groupLine = (g: AccessRegistry["groups"][number]): string =>
  oneLine(`group ${g.id} on ${g.defined_on}, ${g.open ? "open" : "closed"}: ${g.members.join(",")}${g.rule ? ` rule ${JSON.stringify(g.rule)}` : ""}`)
const agentLine = (a: AccessRegistry["agents"][number]): string => oneLine(`agent ${a.id}: serves ${a.serves ?? "nobody"}, started by ${a.started_by}`)

/** Every record a registry holds: what tells it apart, and its line. */
function records(registry: AccessRegistry): Map<string, string> {
  return new Map([
    ...registry.persons.flatMap(p => [
      [JSON.stringify([p.id, p.name, p.state]), personLine(p)] as const,
      ...p.identities.map(i => [JSON.stringify([p.id, i]), identityLine(p, i)] as const),
    ]),
    ...registry.bindings.map(b => [JSON.stringify(b), bindingLine(b)] as const),
    ...registry.roles.map(r => [JSON.stringify(r), roleLine(r)] as const),
    ...registry.groups.map(g => [JSON.stringify(g), groupLine(g)] as const),
    ...registry.agents.map(a => [JSON.stringify(a), agentLine(a)] as const),
  ])
}

const lines = (registry: AccessRegistry): string[] => [...records(registry).values()]

function difference(current: AccessRegistry, next: AccessRegistry): string {
  const before = records(current)
  const after = records(next)
  const only = (of: Map<string, string>, other: Map<string, string>, sign: string): string[] =>
    [...of].filter(([key]) => !other.has(key)).map(([, line]) => `  ${sign} ${line}`)
  return [...only(before, after, "-"), ...only(after, before, "+")].join("\n")
}

const unusable = (read: Exclude<RegistryRead, { state: "ok" }>): string =>
  read.state === "missing"
    ? "there is no access registry: `agentproto access init` creates one, `agentproto access repair` brings back a lost one"
    : `the access registry cannot be used (${oneLine(read.reason)}): run \`agentproto access repair\``

async function readRegistry(): Promise<Extract<RegistryRead, { state: "ok" }>> {
  const read = await readAccessRegistry()
  if (read.state !== "ok") throw new Refused(unusable(read))
  return read
}

const warned = (warnings: readonly string[]): string => (warnings.length > 0 ? `warnings:\n${warnings.map(w => `  ${oneLine(w)}`).join("\n")}\n` : "")

function said(deps: AccessDeps, done: AccessWritten): void {
  deps.out(`Written: revision ${done.registry.revision}.\n`)
  if (done.warning) deps.err(`agentproto access: ${done.warning}\n`)
}

// ── the operator's proof ───────────────────────────────────────────

/** What the operator acts under here: the four things `notTheOperator` reads. */
function terminalProof(deps: AccessDeps): TerminalProof {
  return {
    session: insideDaemonSession(deps.env),
    daemon: startedByDaemon(deps.env),
    interactive: deps.interactive(),
    credential: operatorCredentialState(),
  }
}

function requireOperator(deps: AccessDeps): void {
  const why = notTheOperator(terminalProof(deps))
  if (why !== undefined) throw new Refused(why)
}

async function confirm(deps: AccessDeps): Promise<void> {
  if ((await deps.ask('\nType "yes" to write this; anything else changes nothing: ')).trim() !== "yes") throw new Refused("nothing was changed.")
}

/** Its own confirmation, before going on from a registry the journal does not vouch for. */
async function acceptDrift(deps: AccessDeps, { registry, warnings }: Extract<RegistryRead, { state: "ok" }>): Promise<AcceptedDrift | undefined> {
  const drift = inspectAccessDrift(registry)
  if (drift === undefined) return undefined
  const words = `accept revision ${registry.revision}`
  const { last } = drift
  deps.out(`Warning: ${oneLine(drift.why)}.\n`)
  deps.out(`The file, at revision ${registry.revision}, holds:\n${lines(registry).map(l => `  ${l}`).join("\n")}\n${warned(warnings)}`)
  deps.out(
    `Going on from it may undo the journal's last act${last ? oneLine(` (revision ${last.to}: ${last.act} ${last.ids.join(" ")})`) : ""}.\n`,
  )
  if ((await deps.ask(`Type "${words}" to go on from the file as it is: `)).trim() !== words) throw new Refused("nothing was changed.")
  return drift.seen
}

/** Why no change can be written at all, if so: said before anything is asked. */
function journalProblem(): string | undefined {
  const { unreadable } = readAccessJournal()
  return unreadable === undefined ? undefined : `${unreadable} (${accessJournalPath()}), so the access registry cannot be changed`
}

// ── the changes ────────────────────────────────────────────────────

const newId = (kind: string): string => `${kind}_${randomBytes(6).toString("hex")}`
const VIA = "machine"

const isMachine = (i: Identity): boolean => i.provider === "machine" && i.subject === MACHINE_SUBJECT

/** Who is at the machine, as far as the registry knows: `system` when no active person holds its identity. */
function operator(registry: AccessRegistry): Person | undefined {
  return registry.persons.find(p => p.state === "active" && p.identities.some(i => isMachine(i) && i.state === "active"))
}

const givenBy = (registry: AccessRegistry): string => {
  const person = operator(registry)
  return person ? `user://${person.id}` : "system"
}

const identityRecord = (provider: string, subject: string, linkedBy: string, at: string): Identity => ({
  provider,
  subject,
  origin: "linked",
  linked_by: linkedBy,
  added_at: at,
  proved_at: null,
  state: "active",
})

/** The first person of a host: owner of `host`, with this machine and, when given, a Telegram account. */
function firstOwner(name: string, telegram: string | undefined, at: string): RegistryChange {
  const personId = newId("per")
  const bindingId = newId("bnd")
  return current => ({
    ...current,
    persons: [
      {
        id: personId,
        name,
        state: "active",
        created_by: "system",
        identities: [
          identityRecord("machine", MACHINE_SUBJECT, "system", at),
          ...(telegram === undefined ? [] : [identityRecord("telegram", telegram, "system", at)]),
        ],
      },
    ],
    bindings: [{ id: bindingId, who: `user://${personId}`, role: OWNER_ROLE, on: "host", effect: "allow", given_by: "system", given_at: at, origin: "manual" }],
  })
}

/** Shows an ordinary change, asks, and writes it on the very registry shown. */
async function change(deps: AccessDeps, act: string, apply: RegistryChange, notes: (current: AccessRegistry) => string[] = () => []): Promise<number> {
  const read = await readRegistry()
  const current = read.registry
  const next = planAccessChange(current, apply)
  const shown = difference(current, next)
  if (shown === "") {
    deps.out("Nothing to change.\n")
    return 0
  }
  const problem = journalProblem()
  if (problem !== undefined) throw new Refused(`${problem}.`)
  const accepted = await acceptDrift(deps, read)
  deps.out(`Change to the access registry (revision ${current.revision}):\n${shown}\n`)
  for (const note of notes(current)) deps.out(`${note}\n`)
  await confirm(deps)
  const on = { shown: accessRegistryDigest(current), ...(accepted ? { acceptDrift: accepted } : {}) }
  said(deps, await withAccessLock(access => access.write(apply, { act, via: VIA }, on)))
  return 0
}

function newBinding(effect: "allow" | "deny", values: Values): RegistryChange {
  const who = required(values, "who")
  const on = required(values, "on")
  if ((values.role === undefined) === (values.permissions === undefined)) throw new Refused("give exactly one of --role and --permissions", 2)
  if (values.channel !== undefined && values["not-channel"] !== undefined) throw new Refused("give --channel or --not-channel, not both", 2)
  const named = values.channel ?? values["not-channel"]
  const channels = named?.split(",")
  const unknown = channels?.find(c => !CHANNELS.includes(c))
  if (unknown !== undefined) throw new Refused(`unknown channel "${unknown}" (${CHANNELS.join(", ")})`, 2)
  const bindingId = newId("bnd")
  const at = new Date().toISOString()
  return current => ({
    ...current,
    bindings: [
      ...current.bindings,
      {
        id: bindingId,
        who,
        ...(values.role !== undefined ? { role: values.role } : { permissions: values.permissions!.split(",") }),
        on,
        effect,
        until: values.until ?? null,
        when: channels ? { channel: values.channel !== undefined ? channels : { not: channels } } : null,
        given_by: givenBy(current),
        given_at: at,
        origin: "manual",
      },
    ],
  })
}

function removeBinding(id: string): RegistryChange {
  return current => {
    if (!current.bindings.some(b => b.id === id)) throw new Refused(`no binding "${id}"`)
    return { ...current, bindings: current.bindings.filter(b => b.id !== id) }
  }
}

const IDENTITY_VERBS = ["add", "remove", "suspend", "activate"] as const
type IdentityVerb = (typeof IDENTITY_VERBS)[number]

function identityChange(verb: IdentityVerb, values: Values): RegistryChange {
  const personId = required(values, "person")
  const provider = required(values, "provider")
  const subject = required(values, "subject")
  if (!CHANNELS.includes(provider)) throw new Refused(`unknown provider "${provider}" (${CHANNELS.join(", ")})`, 2)
  const at = new Date().toISOString()
  const matches = (i: Identity): boolean => i.provider === provider && i.subject === subject
  return current => {
    const person = current.persons.find(p => p.id === personId)
    if (!person) throw new Refused(`no person "${personId}"`)
    if (verb !== "add" && !person.identities.some(matches)) throw new Refused("this person has no such identity")
    let identities: readonly Identity[]
    if (verb === "add") identities = [...person.identities, identityRecord(provider, subject, operator(current)?.id ?? person.id, at)]
    else if (verb === "remove") identities = person.identities.filter(i => !matches(i))
    else identities = person.identities.map(i => (matches(i) ? { ...i, state: verb === "suspend" ? "suspended" : "active" } : i))
    return { ...current, persons: current.persons.map(p => (p === person ? { ...p, identities } : p)) }
  }
}

/** What the person is told before an identity is changed. */
function identityNotes(verb: IdentityVerb, values: Values): (current: AccessRegistry) => string[] {
  const { person: id = "", provider = "", subject = "" } = values
  return current => {
    if (verb === "add" || verb === "activate") {
      const person = current.persons.find(p => p.id === id)!
      const held = current.bindings.filter(b => b.who === `user://${id}`).map(b => `  ${bindingLine(b)}`)
      return [
        oneLine(`Nothing proves that the ${provider} account ${quoted(subject)} belongs to ${quoted(person.name)}. Active, it holds what that person holds`) +
          (held.length === 0 ? " (nothing bound to them by name)." : ":"),
        ...held,
      ]
    }
    return provider === "telegram"
      ? [`${OLD_LIST}, the list in use now, is not changed: \`agentproto access withdraw --telegram-id <digits>\` takes the account out of it.`]
      : []
  }
}

// ── persons, and speaking to an agent ──────────────────────────────

/** A new person of this host, held by one account of a channel, and given nothing. */
function personAdd(values: Values): RegistryChange {
  const name = required(values, "name")
  const provider = required(values, "provider")
  const subject = required(values, "subject")
  if (!CHANNELS.includes(provider)) throw new Refused(`unknown provider "${provider}" (${CHANNELS.join(", ")})`, 2)
  const at = new Date().toISOString()
  return current => {
    const holding = current.persons.find(p => p.identities.some(i => i.provider === provider && i.subject === subject))
    if (holding !== undefined) throw new Refused(`that ${provider} account is already held by person "${holding.id}"`)
    const creator = operator(current)
    if (creator === undefined) throw new Refused("this machine's identity is on no active person: run `agentproto access repair` first")
    return {
      ...current,
      persons: [...current.persons, { id: newId("per"), name, state: "active", created_by: creator.id, identities: [identityRecord(provider, subject, creator.id, at)] }],
    }
  }
}

/** What the person is told before another person is created. */
function personNotes(values: Values): (current: AccessRegistry) => string[] {
  const { name = "", provider = "", subject = "" } = values
  return () => [
    oneLine(`Nothing proves that the ${provider} account ${quoted(subject)} belongs to ${quoted(name)}: this records that you said it does.`),
    "The new person holds nothing until a line says what they may do: `agentproto access speak grant --person <id> --agent <id>`.",
  ]
}

/** The act as it is shown: the person, by id and by name, the agent, and the right. */
const speakLine = (card: SpeakCard): string =>
  oneLine(
    `person ${card.person} ${quoted(card.personName)} ${card.act === "grant" ? "may speak to" : "may no longer speak to"} agent ${card.agent}: ` +
      `${card.act === "grant" ? "allow" : "remove"} ${card.permission} on ${card.path} (binding ${card.bindingIds.join(", ")})`,
  )

/**
 * Shows the act as it will be written, asks for a yes on that act, and writes it
 * with the consent `ownerConsent()` mints for it. `writeSpeak` refuses a consent
 * given for another card, and a card older than the file.
 */
async function actSpeak(deps: AccessDeps, act: SpeakAct, values: Values): Promise<number> {
  const read = await readRegistry()
  const current = read.registry
  const planned = speakCard(current, { act, person: required(values, "person"), agent: required(values, "agent"), givenBy: givenBy(current) })
  if ("refused" in planned) throw new Refused(planned.refused)
  const { card, note } = planned
  const problem = journalProblem()
  if (problem !== undefined) throw new Refused(`${problem}.`)
  const accepted = await acceptDrift(deps, read)
  deps.out(`Change to the access registry (revision ${current.revision}):\n  ${act === "grant" ? "+" : "-"} ${speakLine(card)}\n`)
  if (note !== undefined) deps.out(`${oneLine(note)}\n`)
  const typed = await deps.ask('\nType "yes" to write this; anything else changes nothing: ')
  const answer = ownerConsent(terminalProof(deps), typed, card)
  if (!("consent" in answer)) throw new Refused(answer.refused)
  said(deps, await withAccessLock(access => writeSpeak(access, card, answer.consent, { via: VIA, ...(accepted === undefined ? {} : { acceptDrift: accepted }) })))
  return 0
}

/** The denies each of which alone keeps `ok` from holding, when it holds without any. */
function deniesInTheWay(registry: AccessRegistry, ok: (r: AccessRegistry) => boolean): Binding[] {
  const others = registry.bindings.filter(b => b.effect !== "deny")
  if (!ok({ ...registry, bindings: others })) return []
  return registry.bindings.filter(b => b.effect === "deny" && !ok({ ...registry, bindings: [...others, b] }))
}

const activeOwners = (registry: AccessRegistry): Person[] => registry.persons.filter(p => p.state === "active" && ownsHostForGood(registry, p))

/** Whether an owner gets in through this machine's identity. */
const getsInFromHere = (registry: AccessRegistry, now: Date): boolean =>
  keepsAnOwner({ ...registry, persons: registry.persons.map(p => ({ ...p, identities: p.identities.filter(isMachine) })) }, now)

/**
 * What the denies between an owner and a way in are, owner by owner. One owner is
 * enough, so those of two owners are never said to be lifted together.
 */
function denyAdvice(registry: AccessRegistry, ways: readonly { owner: string; ok: (r: AccessRegistry) => boolean }[], whom: string): string | undefined {
  const found = ways.map(w => ({ owner: w.owner, denies: deniesInTheWay(registry, w.ok) })).filter(w => w.denies.length > 0)
  const [first] = found
  if (first === undefined) return undefined
  const said = (denies: readonly Binding[]): string => denies.map(bindingLine).join("; ")
  if (new Set(found.map(w => said(w.denies))).size === 1) {
    return `as a deny stops ${whom}: ${said(first.denies)}. Lift ${first.denies.length === 1 ? "it" : "them"} first (agentproto access remove <binding id>)`
  }
  return `as denies stop each owner: ${found.map(w => `for ${w.owner}: ${said(w.denies)}`).join(" | ")}. One owner is enough: lift what is named for one of them only (agentproto access remove <binding id>)`
}

// ── withdraw ───────────────────────────────────────────────────────

const holdsAccount = (registry: AccessRegistry, id: string): boolean =>
  registry.persons.some(p => p.identities.some(i => i.provider === "telegram" && i.subject === id))

const withoutAccount =
  (id: string): RegistryChange =>
  current => ({
    ...current,
    persons: current.persons.map(p => ({ ...p, identities: p.identities.filter(i => !(i.provider === "telegram" && i.subject === id)) })),
  })

function setting(config: AgentprotoConfig, path: readonly string[]): unknown {
  return path.reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), config)
}

const names = (list: unknown, id: string): boolean => Array.isArray(list) && list.some(x => String(x) === id)

const OLD_LIST = "apps.ownerOpening.telegramIds"
const OTHER_SETTINGS = ["approvals.humanTelegramIds", "approvals.permissionTelegramUserIds", "accounts.phoneConnect.telegramIds"]

// ── Telegram door ──────────────────────────────────────────────────

const DOOR_KEY = "access.doors.telegram"
const DOOR_CONFIG_OPTIONS = { rejectDuplicateKeys: true, preserveVersion: true }
const doorValue = (on: boolean): string => on ? '"registry"' : "(absent)"
const opening = (config: AgentprotoConfig): unknown => setting(config, ["apps", "ownerOpening"])
const readDoorConfig = (): Promise<AgentprotoConfig> => loadConfigStrict(undefined, DOOR_CONFIG_OPTIONS)

class UnsupportedAccessSection extends Refused {
  constructor() {
    super("config.json has an unsupported access section. Correct it before changing the Telegram door.")
  }
}

function usableDoorSwitch(config: AgentprotoConfig): Exclude<DoorSwitch, "invalid"> {
  const state = telegramDoorSwitch(config.access)
  if (state === "invalid") throw new UnsupportedAccessSection()
  return state
}

function ownerTelegramIds(registry: AccessRegistry): string[] {
  return activeOwners(registry).flatMap(p => p.identities.filter(i => i.provider === "telegram" && i.state === "active").map(i => i.subject))
}

type DoorConfigRead = { config: AgentprotoConfig; problem?: never } | { config?: never; problem: string }
type DoorChange = { switch?: "absent" | "registry"; registry?: RegistryRead; warnDrift?: boolean }

async function readDoorConfigForInit(): Promise<DoorConfigRead> {
  try {
    return { config: await readDoorConfig() }
  } catch (error) {
    if (!(error instanceof ConfigUnreadableError)) throw error
    return { problem: error.message }
  }
}

function doorState(value: DoorSwitch, registry: RegistryRead): DoorState {
  return value === "registry" ? { switch: value, registry } : { switch: value }
}

function doorSnapshot(configRead: DoorConfigRead, read: RegistryRead, change: DoorChange) {
  const { config } = configRead
  const before = config === undefined ? "invalid" : telegramDoorSwitch(config.access)
  const after = change.switch ?? before
  const next = change.registry ?? read
  const impact = previewTelegramDoor(config?.apps, doorState(before, read), doorState(after, next))
  const drift = change.warnDrift && read.state === "ok" ? accessDrift(read.registry) : undefined
  return { configRead, read, next, before, after, impact, drift }
}

type DoorSnapshot = ReturnType<typeof doorSnapshot>

function recheckDoor(shown: DoorSnapshot, current: DoorSnapshot, creating = false): void {
  const registryKey = (read: RegistryRead) => read.state === "ok" ? accessRegistryDigest(read.registry) : read
  if (!isDeepStrictEqual(registryKey(shown.read), registryKey(current.read)) || shown.drift !== current.drift) {
    throw new Refused("the access registry changed during confirmation. Run the command again.")
  }
  const earlier = shown.configRead.config
  const later = current.configRead.config
  if (shown.before !== current.before || shown.after !== current.after ||
      shown.configRead.problem !== current.configRead.problem ||
      !isDeepStrictEqual(earlier && opening(earlier), later && opening(later)) ||
      !isDeepStrictEqual(earlier?.apps?.isolated, later?.apps?.isolated) ||
      (creating && !isDeepStrictEqual(earlier, later))) {
    throw new Refused("the Telegram door or owner opening changed during confirmation. Run the command again.")
  }
  if (!isDeepStrictEqual(shown.impact, current.impact)) {
    throw new Refused("the installed apps or Telegram entry decisions changed during confirmation. Run the command again.")
  }
}

function previewDoor(deps: AccessDeps, shown: DoorSnapshot, showSwitch: boolean): void {
  const { before, after, read, next, impact } = shown
  const config = shown.configRead.config ?? {}
  if (showSwitch) deps.out(`config.json: ${DOOR_KEY}: ${doorValue(before === "registry")} -> ${doorValue(after === "registry")}\n`)
  const state = readOwnerOpeningSetting(config.apps)
  const list = setting(config, OLD_LIST.split("."))
  const ids = Array.isArray(list) ? new Set(list) : new Set()
  const registry = next.state === "ok" ? next.registry : EMPTY_REGISTRY
  const label = (id: string): string => oneLine(quoted(id))
  const owners = new Map(activeOwners(registry).flatMap(person =>
    person.identities.filter(i => i.provider === "telegram").map(i => [i.subject, person] as const),
  ))
  const account = (id: string): string => {
    const owner = owners.get(id)
    return owner ? `${label(id)} (owner ${label(owner.name)})` : label(id)
  }
  const unlisted = ownerTelegramIds(registry).filter(id => !ids.has(id))
  if (unlisted.length) deps.out(`Warning: Telegram owner accounts missing from ${OLD_LIST}: ${unlisted.map(account).join(", ")}.\n`)
  if (state.state !== "on" || state.telegramBotIds.length === 0) {
    deps.out("Warning: apps.ownerOpening is not enabled or usable.\n")
    return
  }
  if (impact === undefined) {
    deps.out("Warning: The installed app list cannot be read. Changes to Telegram app entry cannot be checked.\n")
    return
  }
  if (before === "registry" && read.state === "missing" && next.state === "ok" && impact.changes.some(c => c.allowed)) {
    deps.out("The Telegram door is already on. Creating the registry will restore entry where the new record allows it.\n")
  }
  const affected = new Map<string, { allowed: boolean; apps: string[] }>()
  for (const { subject, appId, allowed } of impact.changes) {
    const entry = affected.get(subject)
    if (entry) entry.apps.push(appId)
    else affected.set(subject, { allowed, apps: [appId] })
  }
  const gain = read.state === "missing" && next.state === "ok" ? "will gain entry to" : "will regain entry to"
  for (const [id, entry] of [...affected].sort(([a], [b]) => Number(owners.has(b)) - Number(owners.has(a)))) {
    const change = entry.allowed ? gain : "will be refused entry to"
    deps.out(`Warning: Telegram account ${account(id)} ${change}: ${entry.apps.map(label).join(", ")}.\n`)
  }
}

async function updateDoorConfig(
  shown: DoorSnapshot,
  change: DoorChange,
  read: () => Promise<RegistryRead>,
  create?: () => Promise<void>,
): Promise<void> {
  try {
    await updateConfig(async current => {
      recheckDoor(shown, doorSnapshot({ config: current }, await read(), change), create !== undefined)
      if (create) await create()
      if (shown.before === shown.after) return { value: undefined }
      const { access: _, ...rest } = current
      // The switch parser accepts only this key and its parents within access.
      return { config: shown.after === "registry" ? { ...rest, access: { doors: { telegram: "registry" } } } : rest, value: undefined }
    }, DOOR_CONFIG_OPTIONS)
  } catch (error) {
    if (error instanceof ConfigUnreadableError) {
      throw new Refused("the Telegram door configuration changed during confirmation. Run the command again.")
    }
    throw error
  }
}

const saidDoor = (deps: AccessDeps, on: boolean): void =>
  deps.out(`Telegram door is ${on ? "on" : "off"} (${DOOR_KEY} = ${doorValue(on)}).\n`)

async function setDoor(deps: AccessDeps, on: boolean): Promise<number> {
  const config = await readDoorConfig()
  const state = usableDoorSwitch(config)
  const read = await readAccessRegistry()
  if (on && read.state !== "ok") throw new Refused(unusable(read))
  if (on && read.state === "ok" && ownerTelegramIds(read.registry).length === 0) {
    throw new Refused("turning on the Telegram door requires an active owner with an active Telegram identity.")
  }
  if ((state === "registry") === on) {
    deps.out(`Telegram door is already ${on ? "on" : "off"} (${DOOR_KEY} = ${doorValue(on)}).\n`)
    return 0
  }
  const change: DoorChange = { switch: on ? "registry" : "absent", warnDrift: on }
  const shown = doorSnapshot({ config }, read, change)
  previewDoor(deps, shown, true)
  if (shown.drift !== undefined) deps.out(`WARNING: ${oneLine(shown.drift)}.\n`)
  await confirm(deps)
  if (read.state === "ok") {
    await withAccessLock(access => updateDoorConfig(shown, change, () => access.read()))
  } else {
    // Turning off must work even when the broken registry's directory cannot be locked.
    await updateDoorConfig(shown, change, readAccessRegistry)
  }
  saidDoor(deps, on)
  return 0
}

/** What to do before the account that is the last owner's way in can be taken out. */
function lastWayIn(registry: AccessRegistry, id: string, why: string): string {
  const now = new Date()
  const without = withoutAccount(id)
  const owners = activeOwners(registry)
  /** Whether `owner` gets in, by any identity they hold. */
  const getsIn = (owner: string, r: AccessRegistry): boolean =>
    keepsAnOwner({ ...r, persons: r.persons.map(p => (p.id === owner ? p : { ...p, identities: [] })) }, now)
  const held = denyAdvice(
    registry,
    owners.map(o => ({ owner: o.id, ok: r => getsIn(o.id, without(r)) })),
    "them",
  )
  if (held !== undefined) return `${why}, ${held}`
  const holder = registry.persons.find(p => p.identities.some(i => i.provider === "telegram" && i.subject === id))!
  const mine = holder.identities.find(isMachine)
  const taken = mine === undefined && registry.persons.some(p => p.identities.some(isMachine))
  if (taken || !owners.includes(holder)) return `${why}. Run \`agentproto access repair\` first: it gives this machine to an owner`
  if (mine?.state === "active") return why
  const verb = mine === undefined ? "add" : "activate"
  const command = `agentproto access identity ${verb} --person ${holder.id} --provider machine --subject ${MACHINE_SUBJECT}`
  const step = `${verb} this machine's identity ${mine === undefined ? "to" : "of"} that person (${command})`
  // With this machine theirs, a deny may still stand in the way.
  const give = identityChange(verb, { person: holder.id, provider: "machine", subject: MACHINE_SUBJECT })
  const still = denyAdvice(registry, [{ owner: holder.id, ok: r => getsIn(holder.id, give(without(r))) }], "them")
  return still === undefined ? `${why}. First ${step}` : `${why}, ${still}, then ${step}`
}

/** Takes the account out of the list the registry replaces. An emptied list stays, and lets nobody in. */
function removeFromOldList(id: string): Promise<boolean> {
  return updateConfig(current => {
    const apps = current.apps as Record<string, unknown> | undefined
    const opening = apps?.ownerOpening
    if (!isRecord(opening) || !names(opening.telegramIds, id)) return { value: false }
    const telegramIds = (opening.telegramIds as unknown[]).filter(x => String(x) !== id)
    return { config: { ...current, apps: { ...apps, ownerOpening: { ...opening, telegramIds } } }, value: true }
  })
}

async function withdraw(deps: AccessDeps, id: string): Promise<number> {
  const read = await readAccessRegistry()
  const inRegistry = read.state === "ok" && holdsAccount(read.registry, id)
  // A registry that cannot be changed now, but was once written, may still bring the account back when repaired.
  const pending = read.state === "invalid" || (read.state === "missing" && accessWasWritten() !== undefined)
  let config: AgentprotoConfig | undefined
  try {
    config = await loadConfigStrict()
  } catch {
    deps.err(`agentproto access: config.json cannot be read: whether ${OLD_LIST} names this account is not known.\n`)
  }
  const inOldList = config !== undefined && names(setting(config, OLD_LIST.split(".")), id)

  const others = config === undefined ? [] : OTHER_SETTINGS.filter(key => names(setting(config, key.split(".")), id))
  // Taken out of the file by hand, the account may still be in the copy `repair` would restore.
  let inCopy = false
  if (read.state === "ok" && !inRegistry && accessDrift(read.registry) !== undefined) {
    const { restorable, copy } = await inspectAccessRepair()
    inCopy = restorable && copy !== undefined && holdsAccount(copy, id)
  }
  if (others.length > 0) deps.out(`These settings also name this account, and are NOT changed:\n${others.map(k => `  ${k}`).join("\n")}\n`)
  const unrepaired = (): number => {
    deps.err(`agentproto access: ${unusable(read as Exclude<RegistryRead, { state: "ok" }>)}. Then run this command again: the registry may still hold the account.\n`)
    return 1
  }
  /** Where the account may still come back from, once everything else is done. */
  const elsewhere = (): number => {
    if (pending) return unrepaired()
    if (!inCopy) return 0
    deps.err(
      "agentproto access: the access registry does not name this account, but the file is not what the journal last wrote, and the copy " +
        "`agentproto access repair` would restore still does. The next change written from this file (it asks you to accept it first) replaces that copy.\n",
    )
    return 1
  }
  if (!inRegistry && !inOldList) {
    if (config !== undefined) deps.out(`Neither the access registry nor ${OLD_LIST} names this account.\n`)
    return elsewhere() || (config === undefined ? 1 : 0)
  }

  // The registry may refuse (the account is the last owner's only way in): the old list is offered all the same.
  let refusedBy: string | undefined
  let preview = ""
  if (inRegistry) {
    refusedBy = journalProblem()
    if (refusedBy !== undefined) {
      deps.err(`agentproto access: the access registry will NOT be changed: ${oneLine(refusedBy)}.\n`)
      if (!inOldList) return 1
    } else try {
      preview = difference(read.registry, planAccessChange(read.registry, withoutAccount(id)))
    } catch (err) {
      if (!(err instanceof AccessWriteError)) throw err
      refusedBy = lastWayIn(read.registry, id, err.message)
      deps.err(`agentproto access: the access registry will NOT be changed: ${oneLine(refusedBy)}.\n`)
      if (!inOldList) return 1
    }
  }
  const accepted = inRegistry && refusedBy === undefined ? await acceptDrift(deps, read as Extract<RegistryRead, { state: "ok" }>) : undefined
  deps.out("Withdrawing this Telegram account:\n")
  if (preview !== "") deps.out(`${preview}\n`)
  if (inOldList) deps.out(`  - ${id} in ${OLD_LIST} of config.json\n`)
  await confirm(deps)

  let registryFailure = refusedBy
  let listFailure: string | undefined
  let listDone = false
  const clearList = async (): Promise<void> => {
    listDone = true
    try {
      if (await removeFromOldList(id)) deps.out(`Removed from ${OLD_LIST}.\n`)
    } catch (err) {
      listFailure = (err as Error).message
    }
  }
  const clearRegistry = async (access: LockedAccess): Promise<void> => {
    if (inRegistry) {
      if (refusedBy !== undefined) return
      const on = { shown: accessRegistryDigest(read.registry), ...(accepted ? { acceptDrift: accepted } : {}) }
      said(deps, await access.write(withoutAccount(id), { act: "withdraw", via: VIA }, on))
      return
    }
    // It was not there when shown: look again under the lock.
    const now = await access.read()
    if (now.state === "ok") {
      if (holdsAccount(now.registry, id)) registryFailure = "it changed meanwhile and now holds the account"
    } else if (!pending && (now.state === "invalid" || accessWasWritten() !== undefined)) {
      registryFailure = `it changed meanwhile: ${unusable(now)}`
    }
  }
  try {
    // The registry first, then the configuration under its own lock, inside the registry's.
    await withAccessLock(async access => {
      try {
        await clearRegistry(access)
      } catch (err) {
        registryFailure = (err as Error).message
      }
      await clearList()
    })
  } catch (err) {
    // An access directory that cannot even be locked holds no registry to order against.
    const nothingThere = err instanceof ConfigLockError && err.reason === "unavailable" && read.state !== "ok"
    if (!nothingThere) registryFailure ??= (err as Error).message
    if (!listDone) await clearList()
  }

  // The old list is cleared whatever the registry says; what is left is named.
  if (listFailure !== undefined) {
    const where = inRegistry && registryFailure === undefined ? "The account is out of the access registry, but " : ""
    deps.err(`agentproto access: ${where}${OLD_LIST} could not be written (${oneLine(listFailure)}). Run the same command again.\n`)
  }
  if (registryFailure !== undefined) {
    deps.err(`agentproto access: the access registry was not changed and may still hold the account (${oneLine(registryFailure)}).\n`)
  }
  // Named whatever else failed: it is one more place the account may still be.
  const left = elsewhere()
  return listFailure !== undefined || registryFailure !== undefined ? 1 : left
}

// ── repair ─────────────────────────────────────────────────────────

function whyNotRestored(state: AccessRepairState): string {
  if (!state.copy) return "There is no usable copy of the registry."
  const { last } = state.journal
  if (!last) return `The copy is at revision ${state.copy.revision}, and the journal cannot tell whether that is the last one.`
  return `The copy is at revision ${state.copy.revision}, and it is not what the journal's last act (revision ${last.to}) wrote.`
}

/** A registry that reads, where no owner gets in from this machine: the machine is given back to one. */
async function repairMachine(deps: AccessDeps, values: Values, registry: AccessRegistry): Promise<number> {
  const now = new Date()
  const getsIn = (r: AccessRegistry): boolean => getsInFromHere(r, now)
  if (getsIn(registry)) throw new Refused("the access registry reads and an owner gets in from this machine: there is nothing to repair.")
  const owners = activeOwners(registry)
  const account = values["telegram-id"] === undefined ? undefined : telegramId(values)
  if (owners.length > 0 && (account !== undefined || values.name !== undefined)) {
    throw new Refused("an owner is on record: repair only gives them this machine, and takes no option here", 2)
  }
  const at = now.toISOString()
  // `system` links identities of the first person on record only.
  const added = firstOwner(values.name ?? "Owner", account, at)(EMPTY_REGISTRY)
  const linkedBy = (p: Person): string => (p.id === registry.persons[0]?.id || registry.persons.length === 0 ? "system" : p.id)
  const fresh = { ...added, persons: added.persons.map(p => ({ ...p, identities: p.identities.map(i => ({ ...i, linked_by: linkedBy(p) })) })) }
  /** The machine taken from whoever holds it, and given to `owner`, or to a new owner without one. */
  const giveTo =
    (owner: Person | undefined): RegistryChange =>
    current => {
      const persons = current.persons.map(p => {
        const identities = p.identities.filter(i => !isMachine(i))
        return { ...p, identities: p.id === owner?.id ? [...identities, identityRecord("machine", MACHINE_SUBJECT, linkedBy(p), at)] : identities }
      })
      return owner !== undefined
        ? { ...current, persons }
        : { ...current, persons: [...persons, ...fresh.persons], bindings: [...current.bindings, ...fresh.bindings] }
    }
  const targets: readonly (Person | undefined)[] = owners.length > 0 ? owners : [undefined]
  const ways = targets.map(owner => ({ owner: owner?.id ?? "a new owner", give: giveTo(owner) }))
  const apply = ways.find(way => getsIn(way.give(registry)))?.give
  if (apply === undefined) {
    const advice = denyAdvice(
      registry,
      ways.map(way => ({ owner: way.owner, ok: r => getsIn(way.give(r)) })),
      "it",
    )
    throw new Refused(`nothing was changed: this machine would still not get in${advice === undefined ? "" : `, ${advice}`}.`)
  }
  return change(deps, "repair-machine", apply, current => [
    `The registry would then hold:\n${lines(planAccessChange(current, apply)).map(l => `  ${l}`).join("\n")}`,
  ])
}

async function repair(deps: AccessDeps, values: Values): Promise<number> {
  const state = await inspectAccessRepair()
  if (state.read.state === "ok") return repairMachine(deps, values, state.read.registry)
  deps.out(`The access registry is ${state.read.state}${state.read.state === "invalid" ? `: ${oneLine(state.read.reason)}` : "."}\n`)
  if (state.journal.unreadable) {
    throw new Refused(`${state.journal.unreadable} (${accessJournalPath()}): look at it, then correct it or move it away, and run repair again.`)
  }
  const act = { via: VIA }
  const kept = (done: AccessWritten): void => {
    said(deps, done)
    for (const path of done.kept ?? []) deps.out(`Kept: ${oneLine(path)}\n`)
  }
  if (state.restorable && state.copy) {
    deps.out(`Its copy at revision ${state.copy.revision} is what was last written, and would be restored:\n${lines(state.copy).map(l => `  ${l}`).join("\n")}\n`)
    if (!keepsAnOwner(state.copy, new Date())) {
      deps.out("Note: with these records NO OWNER CAN ENTER, as a deny stops them. Lift it afterwards with `agentproto access remove <binding id>`.\n")
    }
    await confirm(deps)
    const done = await withAccessLock(access => access.repair({ restore: true }, { ...act, act: "repair-restore" }, state.shown), { replaceDirectory: true })
    kept(done)
    if (getsInFromHere(done.registry, new Date())) return 0
    deps.err("agentproto access: the registry is restored as shown, but this machine does not get in with it yet: run `agentproto access repair` again.\n")
    return 1
  }

  deps.out(`${whyNotRestored(state)} It is not restored.\n`)
  if (state.lost.length > 0) {
    deps.out("These acts are not in it, so restoring it would undo them (a withdrawn account would come back):\n")
    for (const e of state.lost) deps.out(`  ${oneLine(`revision ${e.to}, ${e.at}: ${e.act} ${e.ids.join(" ")}`)}\n`)
  }
  const create = firstOwner(values.name ?? "Owner", values["telegram-id"] === undefined ? undefined : telegramId(values), new Date().toISOString())
  const next = planAccessChange(EMPTY_REGISTRY, create, state.nextRevision)
  deps.out(`\nInstead, a new owner record can replace everything the registry held (the files it replaces are kept):\n${difference(EMPTY_REGISTRY, next)}\n`)
  if (values["telegram-id"] === undefined) deps.out("Add --telegram-id <digits> to give this record a Telegram account.\n")
  await confirm(deps)
  kept(await withAccessLock(access => access.repair({ change: create }, { ...act, act: "repair-new-owner" }, state.shown), { replaceDirectory: true }))
  return 0
}

// ── the command ────────────────────────────────────────────────────

async function run(deps: AccessDeps, sub: string, rest: readonly string[]): Promise<number> {
  if (sub === "show") {
    const { values } = parse(rest, ["json"])
    const read = await readAccessRegistry()
    const state = await readTelegramDoorSwitch()
    const telegram = state === "absent" ? "off" : state === "registry" && read.state === "ok" ? "on" : "unusable"
    const drift = read.state === "ok" ? accessDrift(read.registry) : undefined
    if (values.json) {
      deps.out(`${visible(JSON.stringify({ ...read, doors: { telegram }, ...(drift === undefined ? {} : { drift }) }, null, 2))}\n`)
      return read.state === "ok" ? 0 : 1
    }
    deps.out(`Telegram door: ${telegram}\n`)
    if (read.state !== "ok") throw new Refused(unusable(read))
    const { registry, warnings } = read
    deps.out(`access registry, revision ${registry.revision}\n${lines(registry).map(l => `  ${l}`).join("\n")}\n`)
    if (drift !== undefined) deps.out(`WARNING: ${oneLine(drift)}.\n`)
    deps.out(warned(warnings))
    return 0
  }
  if (sub === "explain") {
    const { values } = parse(rest, ["identity", "permission", "resource", "json"])
    const identity = required(values, "identity")
    const colon = identity.indexOf(":")
    if (colon < 1) throw new Refused("--identity is <provider>:<subject>", 2)
    const registry = await readAccessRegistry()
    const decision = explain({
      registry,
      identity: { provider: identity.slice(0, colon), subject: identity.slice(colon + 1) },
      permission: required(values, "permission"),
      resource: required(values, "resource"),
      context: { now: new Date() },
      agent: null,
    })
    if (values.json) {
      deps.out(`${visible(JSON.stringify(decision, null, 2))}\n`)
      return 0
    }
    const binding = registry.state === "ok" ? registry.registry.bindings.find(b => b.id === decision.bindingId) : undefined
    deps.out(`${decision.allow ? "allow" : "deny"} (${decision.reason})\n${binding ? `  ${bindingLine(binding)}\n` : ""}`)
    return 0
  }

  if (sub === "init") {
    const { values } = parse(rest, ["telegram-id", "name", "door"])
    if (values.door !== undefined && values.door !== "telegram") throw new Refused("--door takes telegram", 2)
    const account = telegramId(values)
    requireOperator(deps)
    const read = await readAccessRegistry()
    if (read.state !== "missing") throw new Refused(read.state === "ok"
      ? "a registry already exists. Run `agentproto access door telegram on` to finish enabling the Telegram door."
      : unusable(read))
    const create = firstOwner(values.name ?? "Owner", account, new Date().toISOString())
    const written = accessWasWritten()
    if (written !== undefined) throw new Refused(`${written}: run \`agentproto access repair\`.`)
    const next = planAccessChange(EMPTY_REGISTRY, create, 1)
    const switchDoor = values.door === "telegram"
    const configRead = switchDoor ? { config: await readDoorConfig() } : await readDoorConfigForInit()
    if (switchDoor) usableDoorSwitch(configRead.config!)
    const change: DoorChange = {
      ...(switchDoor ? { switch: "registry" } : {}),
      registry: { state: "ok", registry: next, warnings: [] },
    }
    const shown = doorSnapshot(configRead, read, change)
    deps.out(`A new access registry:\n${difference(EMPTY_REGISTRY, next)}\n`)
    if (switchDoor || shown.before === "registry") previewDoor(deps, shown, switchDoor)
    await confirm(deps)
    // Refuse stale previews before even preparing the registry directory. Recheck
    // again with both locks held, in registry-then-configuration order.
    recheckDoor(shown, doorSnapshot(await readDoorConfigForInit(), await readAccessRegistry(), change), true)
    return withAccessLock(async access => {
      let done: AccessWritten | undefined
      const createRegistry = async (): Promise<void> => {
        done = await access.create(create, { act: "init", via: VIA })
        said(deps, done)
      }
      if (!switchDoor) {
        await withConfigLock(CONFIG_FILE_PATH(), async () => {
          recheckDoor(shown, doorSnapshot(await readDoorConfigForInit(), await access.read(), change), true)
          await createRegistry()
        })
        return 0
      }
      try {
        await updateDoorConfig(shown, change, () => access.read(), createRegistry)
        saidDoor(deps, true)
      } catch (error) {
        if (!done) throw error
        const state = await readTelegramDoorSwitch()
        const status = state === "absent" ? "The Telegram door is still off."
          : state === "registry" ? "The setting now reads as on."
          : "The Telegram door setting cannot be used."
        throw new Refused(
          `The registry was written at revision ${done.registry.revision}. The configuration write failed. ${status}\n` +
          `${oneLine((error as Error).message)}\nRun \`agentproto access door telegram on\` to finish or verify the setting.`,
        )
      }
      return 0
    }, { replaceDirectory: true })
  }

  if (sub === "door") {
    const [door, action] = parse(rest, [], 2).positionals
    if (door !== "telegram" || (action !== "on" && action !== "off")) throw new Refused("usage: agentproto access door telegram on|off", 2)
    requireOperator(deps)
    try {
      return await setDoor(deps, action === "on")
    } catch (error) {
      if (action === "off" && (error instanceof ConfigUnreadableError || error instanceof UnsupportedAccessSection)) {
        throw new Refused(`${error.message}\nTo turn the door off, remove the \`access\` section from config.json by hand and fix any remaining JSON errors or duplicate keys.`)
      }
      throw error
    }
  }
  if (sub === "bind" || sub === "deny") {
    const { values } = parse(rest, ["who", "on", "role", "permissions", "until", "channel", "not-channel"])
    const apply = newBinding(sub === "bind" ? "allow" : "deny", values)
    requireOperator(deps)
    return change(deps, sub, apply)
  }
  if (sub === "remove") {
    const [id] = parse(rest, [], 1).positionals
    if (id === undefined) throw new Refused("give the id of one binding", 2)
    requireOperator(deps)
    return change(deps, "remove", removeBinding(id))
  }
  if (sub === "identity") {
    const { values, positionals } = parse(rest, ["person", "provider", "subject"], 1)
    const verb = IDENTITY_VERBS.find(v => v === positionals[0])
    if (verb === undefined) throw new Refused(`identity takes one of: ${IDENTITY_VERBS.join(", ")}`, 2)
    const apply = identityChange(verb, values)
    requireOperator(deps)
    return change(deps, `identity-${verb}`, apply, identityNotes(verb, values))
  }
  if (sub === "ask") {
    const { values } = parse(rest, ["person", "provider", "subject", "agent", "json"])
    const answer = speak({
      registry: await readAccessRegistry(),
      person: required(values, "person"),
      identity: { provider: required(values, "provider"), subject: required(values, "subject") },
      agent: required(values, "agent"),
      context: { now: new Date() },
    })
    const code = answer.records === "read" ? 0 : 1
    if (values.json) {
      deps.out(`${visible(JSON.stringify(answer, null, 2))}\n`)
      return code
    }
    deps.out(`${answer.allow ? "yes" : "no"} (${oneLine(answer.reason)})\n`)
    if (answer.records !== "read") {
      deps.out(
        `the access records are ${answer.records === "missing" ? "missing" : "unusable"}: nothing was answered for ${oneLine(`person ${answer.person}`)}\n`,
      )
    } else if (answer.bindingId !== undefined) {
      deps.out(`  binding ${oneLine(answer.bindingId)}\n`)
    }
    return code
  }
  if (sub === "person") {
    const { values, positionals } = parse(rest, ["name", "provider", "subject"], 1)
    if (positionals[0] !== "add") throw new Refused("usage: agentproto access person add --name <text> --provider <id> --subject <text>", 2)
    const apply = personAdd(values)
    requireOperator(deps)
    return change(deps, "person-add", apply, personNotes(values))
  }
  if (sub === "speak") {
    const { values, positionals } = parse(rest, ["person", "agent"], 1)
    const act = SPEAK_ACTS.find(verb => verb === positionals[0])
    if (act === undefined) throw new Refused(`speak takes one of: ${SPEAK_ACTS.join(", ")}`, 2)
    requireOperator(deps)
    return actSpeak(deps, act, values)
  }
  if (sub === "withdraw") {
    const account = telegramId(parse(rest, ["telegram-id"]).values)
    requireOperator(deps)
    return withdraw(deps, account)
  }
  if (sub === "repair") {
    const { values } = parse(rest, ["telegram-id", "name"])
    requireOperator(deps)
    return repair(deps, values)
  }
  throw new Refused(`unknown subcommand "${sub}".\n\n${ACCESS_USAGE}`, 2)
}

export async function runAccess(args: readonly string[], over: Partial<AccessDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  const [sub, ...rest] = args
  if (sub === undefined || args.includes("--help") || args.includes("-h")) {
    deps.out(ACCESS_USAGE)
    return 0
  }
  try {
    return await run(deps, sub, rest)
  } catch (err) {
    if (!(err instanceof Refused || err instanceof AccessWriteError || err instanceof ConfigLockError ||
      err instanceof ConfigUnreadableError || err instanceof ConfigChangedError)) throw err
    deps.err(`agentproto access ${oneLine(sub)}: ${visible(err.message)}\n`)
    return err instanceof Refused ? err.exit : 1
  }
}
