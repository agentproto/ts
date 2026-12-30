/**
 * `agentproto access`: the local administration of the access registry (who is a
 * person of this host, through which identities, and what is bound to them).
 *
 * Every command that writes needs the operator at this machine: a real terminal,
 * not an agent session, the operator credential, and "yes" typed after the change
 * is shown. No option answers for them. `show` and `explain` only read.
 *
 * The rules of what may be written are the writer's (`@agentproto/runtime/access`),
 * not this command's. Everything printed is escaped.
 */

import { randomBytes } from "node:crypto"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"

import {
  AccessWriteError,
  CHANNELS,
  EMPTY_REGISTRY,
  MACHINE_SUBJECT,
  OWNER_ROLE,
  explain,
  inspectAccessRepair,
  nextAccessRevision,
  planAccessChange,
  readAccessJournal,
  readAccessRegistry,
  withAccessLock,
  type AccessRegistry,
  type AccessRepairState,
  type AccessWritten,
  type Binding,
  type Identity,
  type Person,
  type RegistryChange,
  type RegistryRead,
} from "@agentproto/runtime/access"
import { ConfigLockError, loadConfigStrict, updateConfig, type AgentprotoConfig } from "@agentproto/runtime/config"
import { operatorCredentialState } from "@agentproto/runtime/operator-credential"

import { plain } from "../util/plain-text.js"

export const ACCESS_USAGE = `agentproto access — the persons of this host and what they may do

Usage:
  agentproto access init     --telegram-id <digits> [--name <text>]
  agentproto access show     [--json]
  agentproto access explain  --identity <provider>:<subject> --permission <name> --resource <path> [--json]
  agentproto access bind     --who <principal> --on <resource> (--role <role> | --permissions <a,b>) [options]
  agentproto access deny     --who <principal> --on <resource> (--role <role> | --permissions <a,b>) [options]
  agentproto access remove   <binding id>
  agentproto access identity add|remove|suspend|activate --person <id> --provider <id> --subject <text>
  agentproto access withdraw --telegram-id <digits>
  agentproto access repair   [--telegram-id <digits>] [--name <text>]

  init      the first time only: the first person, owner of \`host\`, with this machine and the Telegram account given.
  show      the persons, the bindings, and what this version does not evaluate.
  explain   the answer the decision gives, with its reason and binding.
  bind      gives a role or permissions on a resource. deny takes them away, and wins.
            Options: --until <timestamp>, --channel <ids> or --not-channel <ids>.
  remove    lifts one binding, any deny included.
  withdraw  takes a Telegram account out of the registry and out of apps.ownerOpening.telegramIds.
  repair    when the registry is missing or unusable: restores the last copy if it is current,
            else offers a new owner record. The broken file is kept.

Every command but show and explain needs a real terminal outside any agent session and this machine's
operator credential, shows the change, and waits for "yes" to be typed. No option answers for you.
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
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(question)
    } finally {
      rl.close()
    }
  },
})

/** A wrong command line, or a change that names nothing: said, and nothing written. */
class Refused extends Error {
  constructor(
    message: string,
    readonly exit = 1,
  ) {
    super(message)
  }
}

const oneLine = (text: string): string => plain(text).replace(/\n/g, "\\n")
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const OPTIONS = {
  "telegram-id": { type: "string" },
  name: { type: "string" },
  who: { type: "string" },
  on: { type: "string" },
  role: { type: "string" },
  permissions: { type: "string" },
  until: { type: "string" },
  channel: { type: "string" },
  "not-channel": { type: "string" },
  identity: { type: "string" },
  permission: { type: "string" },
  resource: { type: "string" },
  person: { type: "string" },
  provider: { type: "string" },
  subject: { type: "string" },
  json: { type: "boolean" },
} as const

type Option = keyof typeof OPTIONS
type Values = Partial<Record<Exclude<Option, "json">, string>> & { json?: boolean }

function parse(args: readonly string[], allowed: readonly Option[]): { values: Values; positionals: string[] } {
  let parsed: { values: Values; positionals: string[] }
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: OPTIONS }) as typeof parsed
  } catch (err) {
    throw new Refused((err as Error).message, 2)
  }
  const extra = Object.keys(parsed.values).find(name => !allowed.includes(name as Option))
  if (extra !== undefined) throw new Refused(`--${extra} does not go with this command`, 2)
  return parsed
}

function required(values: Values, name: Exclude<Option, "json">): string {
  const value = values[name]
  if (value === undefined || value === "") throw new Refused(`--${name} is required`, 2)
  return value
}

function telegramId(values: Values): string {
  const value = required(values, "telegram-id")
  if (!/^\d{1,20}$/.test(value)) throw new Refused("--telegram-id is the account's number, digits only", 2)
  return value
}

// ── what is printed ────────────────────────────────────────────────

function bindingLine(b: Binding): string {
  const what = b.role ?? b.permissions?.join(",") ?? "?"
  const terms = `${b.until ? ` until ${b.until}` : ""}${b.when ? ` when ${JSON.stringify(b.when)}` : ""}`
  return oneLine(`binding ${b.id}: ${b.effect ?? "allow"} ${what} to ${b.who} on ${b.on}${terms}`)
}

const identityLine = (p: Person, i: Identity): string => oneLine(`identity ${i.provider} ${i.subject} of ${p.id}: ${i.state}, ${i.origin}`)
const personLine = (p: Person): string => oneLine(`person ${p.id} "${p.name}": ${p.state}`)

/** Every record a registry holds that this command writes, one line each. */
function lines(registry: AccessRegistry): string[] {
  return [
    ...registry.persons.flatMap(p => [personLine(p), ...p.identities.map(i => identityLine(p, i))]),
    ...registry.bindings.map(bindingLine),
  ]
}

function difference(current: AccessRegistry, next: AccessRegistry): string {
  const before = new Set(lines(current))
  const after = new Set(lines(next))
  return [...[...before].filter(l => !after.has(l)).map(l => `  - ${l}`), ...[...after].filter(l => !before.has(l)).map(l => `  + ${l}`)].join("\n")
}

const unusable = (read: Exclude<RegistryRead, { state: "ok" }>): string =>
  read.state === "missing"
    ? "there is no access registry: `agentproto access init` creates one, `agentproto access repair` brings back a lost one"
    : `the access registry cannot be used (${oneLine(read.reason)}): run \`agentproto access repair\``

async function readRegistry(): Promise<AccessRegistry> {
  const read = await readAccessRegistry()
  if (read.state !== "ok") throw new Refused(unusable(read))
  return read.registry
}

function said(deps: AccessDeps, done: AccessWritten): void {
  deps.out(`Written: revision ${done.registry.revision}.\n`)
  if (done.warning) deps.err(`agentproto access: ${done.warning}\n`)
}

// ── the operator's proof ───────────────────────────────────────────

function requireOperator(deps: AccessDeps): void {
  if ((deps.env.AGENTPROTO_SESSION_ID ?? "") !== "") throw new Refused("this command is for the operator and is refused inside an agent session. Run it from your own terminal.")
  if (!deps.interactive()) throw new Refused("this command needs a real terminal: it asks you at the keyboard, and reads nothing from a pipe or a file.")
  if (operatorCredentialState() !== "valid") throw new Refused("this machine has no valid operator credential. See `agentproto operator-credential status`.")
}

async function confirm(deps: AccessDeps): Promise<void> {
  if ((await deps.ask('\nType "yes" to write this; anything else changes nothing: ')).trim() !== "yes") throw new Refused("nothing was changed.")
}

// ── the changes ────────────────────────────────────────────────────

const newId = (kind: string): string => `${kind}_${randomBytes(6).toString("hex")}`
const VIA = "machine"

/** Who is at the machine, as far as the registry knows: `system` when nobody holds its identity. */
function operator(registry: AccessRegistry): Person | undefined {
  return registry.persons.find(p => p.identities.some(i => i.provider === "machine" && i.subject === MACHINE_SUBJECT))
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

/** Shows an ordinary change, asks, and writes it on the very revision shown. */
async function change(deps: AccessDeps, act: string, apply: RegistryChange): Promise<number> {
  const current = await readRegistry()
  const next = planAccessChange(current, apply)
  const shown = difference(current, next)
  if (shown === "") {
    deps.out("Nothing to change.\n")
    return 0
  }
  deps.out(`Change to the access registry (revision ${current.revision}):\n${shown}\n`)
  await confirm(deps)
  said(deps, await withAccessLock(access => access.write(apply, { act, via: VIA }, current.revision)))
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
  const pending = read.state !== "ok" && (read.state === "invalid" || readAccessJournal().entries.length > 0)
  let config: AgentprotoConfig | undefined
  try {
    config = await loadConfigStrict()
  } catch {
    deps.err("agentproto access: config.json cannot be read, so its lists cannot be checked.\n")
  }
  const inOldList = config === undefined || names(setting(config, OLD_LIST.split(".")), id)

  const others = config === undefined ? [] : OTHER_SETTINGS.filter(key => names(setting(config, key.split(".")), id))
  if (others.length > 0) deps.out(`These settings also name this account, and are NOT changed:\n${others.map(k => `  ${k}`).join("\n")}\n`)
  const unrepaired = (): number => {
    deps.err(`agentproto access: ${unusable(read as Exclude<RegistryRead, { state: "ok" }>)}. Then run this command again: the registry may still hold the account.\n`)
    return 1
  }
  if (!inRegistry && !inOldList) {
    deps.out(`Neither the access registry nor ${OLD_LIST} names this account.\n`)
    return pending ? unrepaired() : 0
  }

  deps.out("Withdrawing this Telegram account:\n")
  if (inRegistry) deps.out(`${difference(read.registry, planAccessChange(read.registry, withoutAccount(id)))}\n`)
  if (inOldList) deps.out(`  - ${id} in ${OLD_LIST} of config.json\n`)
  await confirm(deps)

  const oldList = async (): Promise<boolean> => {
    try {
      if (await removeFromOldList(id)) deps.out(`Removed from ${OLD_LIST}.\n`)
      return true
    } catch (err) {
      const where = inRegistry ? "The account is out of the access registry, but " : ""
      deps.err(`agentproto access: ${where}${OLD_LIST} could not be written (${oneLine((err as Error).message)}). Run the same command again.\n`)
      return false
    }
  }
  let written: boolean
  try {
    // The registry first, then the configuration under its own lock, inside the registry's.
    written = await withAccessLock(async access => {
      if (inRegistry) said(deps, await access.write(withoutAccount(id), { act: "withdraw", via: VIA }, read.registry.revision))
      return oldList()
    })
  } catch (err) {
    // An access directory that cannot even be locked holds no registry to order against.
    if (!(err instanceof ConfigLockError && err.reason === "unavailable" && read.state !== "ok")) throw err
    written = await oldList()
  }
  if (!written) return 1
  return pending ? unrepaired() : 0
}

// ── repair ─────────────────────────────────────────────────────────

function whyNotRestored(state: AccessRepairState): string {
  if (!state.copy) return "There is no usable copy of the registry."
  if (state.journalRevision === undefined) return `The copy is at revision ${state.copy.revision}, and the journal cannot tell whether that is the last one.`
  return `The copy is at revision ${state.copy.revision} and the journal's last act made revision ${state.journalRevision}.`
}

async function repair(deps: AccessDeps, values: Values): Promise<number> {
  const state = await inspectAccessRepair()
  if (state.read.state === "ok") throw new Refused("the access registry reads: there is nothing to repair.")
  deps.out(`The access registry is ${state.read.state}${state.read.state === "invalid" ? `: ${oneLine(state.read.reason)}` : "."}\n`)
  const act = { via: VIA }
  if (state.restorable && state.copy) {
    deps.out(`Its copy at revision ${state.copy.revision} is current, and would be restored:\n${lines(state.copy).map(l => `  ${l}`).join("\n")}\n`)
    await confirm(deps)
    said(deps, await withAccessLock(access => access.repair({ restore: true }, { ...act, act: "repair-restore" }), { replaceDirectory: true }))
    return 0
  }

  deps.out(`${whyNotRestored(state)} It is not restored.\n`)
  if (state.lost.length > 0) {
    deps.out("These acts are not in it, so restoring it would undo them (a withdrawn account would come back):\n")
    for (const e of state.lost) deps.out(`  ${oneLine(`revision ${e.to}, ${e.at}: ${e.act} ${e.ids.join(" ")}`)}\n`)
  }
  const create = firstOwner(values.name ?? "Owner", values["telegram-id"] === undefined ? undefined : telegramId(values), new Date().toISOString())
  const next = planAccessChange(EMPTY_REGISTRY, create, nextAccessRevision())
  deps.out(`\nInstead, a new owner record can replace everything the registry held (the broken file is kept):\n${difference(EMPTY_REGISTRY, next)}\n`)
  if (values["telegram-id"] === undefined) deps.out("Add --telegram-id <digits> to give this record a Telegram account.\n")
  await confirm(deps)
  said(deps, await withAccessLock(access => access.repair({ change: create }, { ...act, act: "repair-new-owner" }), { replaceDirectory: true }))
  return 0
}

// ── the command ────────────────────────────────────────────────────

async function run(deps: AccessDeps, sub: string, rest: readonly string[]): Promise<number> {
  if (sub === "show") {
    const { values } = parse(rest, ["json"])
    const read = await readAccessRegistry()
    if (values.json) {
      deps.out(`${plain(JSON.stringify(read, null, 2))}\n`)
      return read.state === "ok" ? 0 : 1
    }
    if (read.state !== "ok") throw new Refused(unusable(read))
    const { registry, warnings } = read
    deps.out(`access registry, revision ${registry.revision}\n${lines(registry).map(l => `  ${l}`).join("\n")}\n`)
    if (warnings.length > 0) deps.out(`warnings:\n${warnings.map(w => `  ${oneLine(w)}`).join("\n")}\n`)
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
      deps.out(`${plain(JSON.stringify(decision, null, 2))}\n`)
      return 0
    }
    const binding = registry.state === "ok" ? registry.registry.bindings.find(b => b.id === decision.bindingId) : undefined
    deps.out(`${decision.allow ? "allow" : "deny"} (${decision.reason})\n${binding ? `  ${bindingLine(binding)}\n` : ""}`)
    return 0
  }

  if (sub === "init") {
    const { values, positionals } = parse(rest, ["telegram-id", "name"])
    if (positionals.length > 0) throw new Refused("init takes no argument", 2)
    const account = telegramId(values)
    requireOperator(deps)
    const read = await readAccessRegistry()
    if (read.state !== "missing") throw new Refused(read.state === "ok" ? "a registry already exists." : unusable(read))
    const create = firstOwner(values.name ?? "Owner", account, new Date().toISOString())
    if (readAccessJournal().entries.length > 0) throw new Refused("a registry was written here before and is gone: run `agentproto access repair`.")
    const next = planAccessChange(EMPTY_REGISTRY, create, 1)
    deps.out(`A new access registry:\n${difference(EMPTY_REGISTRY, next)}\n`)
    await confirm(deps)
    said(deps, await withAccessLock(access => access.create(create, { act: "init", via: VIA }), { replaceDirectory: true }))
    return 0
  }
  if (sub === "bind" || sub === "deny") {
    const { values, positionals } = parse(rest, ["who", "on", "role", "permissions", "until", "channel", "not-channel"])
    if (positionals.length > 0) throw new Refused(`${sub} takes options only`, 2)
    const apply = newBinding(sub === "bind" ? "allow" : "deny", values)
    requireOperator(deps)
    return change(deps, sub, apply)
  }
  if (sub === "remove") {
    const [id, ...more] = parse(rest, []).positionals
    if (id === undefined || more.length > 0) throw new Refused("give the id of one binding", 2)
    requireOperator(deps)
    return change(deps, "remove", removeBinding(id))
  }
  if (sub === "identity") {
    const { values, positionals } = parse(rest, ["person", "provider", "subject"])
    const verb = IDENTITY_VERBS.find(v => v === positionals[0])
    if (verb === undefined || positionals.length > 1) throw new Refused(`identity takes one of: ${IDENTITY_VERBS.join(", ")}`, 2)
    const apply = identityChange(verb, values)
    requireOperator(deps)
    return change(deps, `identity-${verb}`, apply)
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
    if (!(err instanceof Refused || err instanceof AccessWriteError || err instanceof ConfigLockError)) throw err
    deps.err(`agentproto access ${oneLine(sub)}: ${plain(err.message)}\n`)
    return err instanceof Refused ? err.exit : 1
  }
}
