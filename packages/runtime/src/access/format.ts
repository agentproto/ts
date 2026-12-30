/**
 * The format of the access registry (`<agentproto home>/access/registry.json`):
 * its records and the strict reading of them. An unknown field, a wrong type, a
 * duplicate or a wrong VALUE for a known key refuses the whole file, and that
 * holds for the known keys of `when` too. An unknown KEY of `when`, or a
 * well-shaped part not implemented yet (another role, a group, `hours`,
 * `identity_origin`), passes and is reported as not evaluated (`evaluated.ts`).
 * One file, one `revision` and (for a writer) one lock cover all five lists.
 */

export const IDENTITY_ORIGINS = ["proved", "linked"] as const
export const BINDING_ORIGINS = [
  "manual",
  "invitation",
  "rule",
  "request-always",
  "request-never",
  "agent-loan",
  "default",
  "migration",
] as const
export const IDENTITY_STATES = ["active", "suspended", "pending"] as const
export const ROLE_SOURCES = ["base", "app", "custom"] as const

/** The permission of a tool that declared none: only an owner holds it, and no list can name it. */
export const UNDECLARED_PERMISSION = "undeclared"
/** Exactly `<family>.<object>.<verb>`. No pattern can be written: the evaluator reads a trailing `*` as a wildcard. */
export const PERMISSION_RE = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*$/

export interface Identity {
  /** The id of a channel adapter. */
  provider: string
  /** The provider's own stable id for the account, compared as an exact string. */
  subject: string
  origin: (typeof IDENTITY_ORIGINS)[number]
  /** A person id (or `system`, first person only) when `origin` is `linked`, else `null`. */
  linked_by: string | null
  added_at: string
  proved_at: string | null
  /** `pending`: not confirmed yet, counts for nothing. */
  state: (typeof IDENTITY_STATES)[number]
}

export interface Person {
  id: string
  /** Display only, never used to decide. */
  name: string
  state: "active" | "disabled"
  /** A person id, `system` or `self`. */
  created_by: string
  identities: readonly Identity[]
}

/** A binding: this principal has this role (or these permissions) on this resource. */
export interface Binding {
  id: string
  who: string
  /** Exactly one of `role` and `permissions` is set. */
  role?: string | null
  permissions?: readonly string[] | null
  on: string
  /** Default `allow`. */
  effect?: "allow" | "deny"
  until?: string | null
  /**
   * `channel` (provider ids, or `{ not: [...] }`), `identity_origin` (only
   * `proved`: any other value refuses the file) and `hours`. An unknown key is
   * kept and reported as not evaluated: an allow then grants nothing, a deny
   * always applies.
   */
  when?: Readonly<Record<string, unknown>> | null
  given_by: string
  given_at: string
  origin: (typeof BINDING_ORIGINS)[number]
}

export interface Role {
  id: string
  title: string
  source: (typeof ROLE_SOURCES)[number]
  defined_on: string
  permissions: readonly string[]
}

export interface Group {
  id: string
  defined_on: string
  members: readonly string[]
  rule?: { source: string; ref: string } | null
  open: boolean
}

export interface Agent {
  id: string
  serves: string | null
  started_by: string
}

export interface AccessRegistry {
  version: 1
  revision: number
  persons: readonly Person[]
  bindings: readonly Binding[]
  roles: readonly Role[]
  groups: readonly Group[]
  agents: readonly Agent[]
}

const MAX_PERSONS = 10_000
const MAX_IDENTITIES = 64
const MAX_BINDINGS = 10_000
const MAX_LIST = 256
const MAX_STRING = 2048

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
/** A channel adapter id. The list of adapters may grow: any well-formed id is a valid provider. */
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/
const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/

class Invalid extends Error {}

function check(ok: unknown, where: string, rule: string): asserts ok {
  if (!ok) throw new Invalid(`${where} ${rule}`)
}

function record(raw: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  check(typeof raw === "object" && raw !== null && !Array.isArray(raw), where, "is not an object")
  check(Object.keys(raw).every(k => keys.includes(k)), where, "has an unknown field")
  return raw as Record<string, unknown>
}

function list(raw: unknown, where: string, max: number): unknown[] {
  check(Array.isArray(raw), where, "is not a list")
  check(raw.length <= max, where, "is too long")
  return raw
}

function text(raw: unknown, where: string): string {
  check(typeof raw === "string" && raw.length > 0 && raw.length <= MAX_STRING, where, "is not a non-empty string")
  return raw
}

function oneOf<T extends string>(raw: unknown, where: string, values: readonly T[]): T {
  check((values as readonly unknown[]).includes(raw), where, "is not one of the allowed values")
  return raw as T
}

function id(raw: unknown, where: string): string {
  const value = text(raw, where)
  check(ID_RE.test(value), where, "is not an id")
  return value
}

/** `<scheme>://<something>`, for the schemes given. */
function ref(raw: unknown, where: string, schemes: readonly string[]): string {
  const value = text(raw, where)
  check(schemes.some(s => value.startsWith(`${s}://`) && value.length > s.length + 3), where, "is not a reference of the expected kind")
  return value
}

function provider(raw: unknown, where: string): string {
  const value = text(raw, where)
  check(PROVIDER_RE.test(value), where, "is not a provider id")
  return value
}

function permissionList(raw: unknown, where: string): string[] {
  const names = list(raw, where, MAX_LIST).map(p => text(p, where))
  check(names.length > 0 && names.every(p => p.length <= 200 && PERMISSION_RE.test(p)), where, "is not a list of permission names")
  return names
}

function timestamp(raw: unknown, where: string): string {
  const day = typeof raw === "string" ? TIMESTAMP_RE.exec(raw)?.[1] : undefined
  // The round trip refuses a day that does not exist (30 February).
  const midnight = Date.parse(`${day}T00:00:00Z`)
  check(day !== undefined && !Number.isNaN(midnight) && new Date(midnight).toISOString().startsWith(day), where, "is not a timestamp")
  return raw as string
}

function parseIdentity(raw: unknown, where: string, firstPerson: boolean): Identity {
  const o = record(raw, where, ["provider", "subject", "origin", "linked_by", "added_at", "proved_at", "state"])
  const origin = oneOf(o.origin, `${where}.origin`, IDENTITY_ORIGINS)
  let linkedBy: string | null = null
  if (origin === "linked") {
    linkedBy = id(o.linked_by, `${where}.linked_by`)
    check(linkedBy !== "self", `${where}.linked_by`, "is a reserved word, never a person")
    check(linkedBy !== "system" || firstPerson, `${where}.linked_by`, "may be `system` only for the first person")
  } else {
    check(o.linked_by === null, `${where}.linked_by`, "must be null for a proved identity")
  }
  return {
    provider: provider(o.provider, `${where}.provider`),
    subject: text(o.subject, `${where}.subject`),
    origin,
    linked_by: linkedBy,
    added_at: timestamp(o.added_at, `${where}.added_at`),
    proved_at: o.proved_at === null ? null : timestamp(o.proved_at, `${where}.proved_at`),
    state: oneOf(o.state, `${where}.state`, IDENTITY_STATES),
  }
}

function parsePerson(raw: unknown, where: string, firstPerson: boolean): Person {
  const o = record(raw, where, ["id", "name", "state", "created_by", "identities"])
  const personId = id(o.id, `${where}.id`)
  check(personId !== "system" && personId !== "self", `${where}.id`, "is a reserved word")
  return {
    id: personId,
    name: text(o.name, `${where}.name`),
    state: oneOf(o.state, `${where}.state`, ["active", "disabled"] as const),
    created_by: id(o.created_by, `${where}.created_by`),
    identities: list(o.identities, `${where}.identities`, MAX_IDENTITIES).map((i, n) =>
      parseIdentity(i, `${where}.identities[${n}]`, firstPerson),
    ),
  }
}

/** The known `when` keys must be well formed; unknown keys are kept for the engine to read as broken. */
function parseWhen(raw: unknown, where: string): Record<string, unknown> {
  check(typeof raw === "object" && raw !== null && !Array.isArray(raw), where, "is not an object")
  const o = raw as Record<string, unknown>
  if (Object.hasOwn(o, "channel")) {
    const at = `${where}.channel`
    const channels = Array.isArray(o.channel) ? o.channel : record(o.channel, at, ["not"]).not
    const names = list(channels, at, MAX_LIST)
    check(names.length > 0, at, "is empty")
    names.forEach(c => provider(c, at))
  }
  // `proved` means "only through an identity its holder proved". No condition says "only through one someone else
  // linked", so `linked` here is a mistake in the file: `IDENTITY_ORIGINS` is the vocabulary of a record, not of this.
  if (Object.hasOwn(o, "identity_origin")) oneOf(o.identity_origin, `${where}.identity_origin`, ["proved"] as const)
  if (Object.hasOwn(o, "hours")) {
    const hours = text(o.hours, `${where}.hours`)
    check(HOURS_RE.test(hours) && hours.slice(0, 5) !== hours.slice(6), `${where}.hours`, "is not a range HH:MM-HH:MM")
  }
  return o
}

function parseBindingAt(raw: unknown, where: string): Binding {
  const o = record(raw, where, ["id", "who", "role", "permissions", "on", "effect", "until", "when", "given_by", "given_at", "origin"])
  const bindingId = id(o.id, `${where}.id`)
  const role = o.role ?? null
  const permissions = o.permissions ?? null
  check((role === null) !== (permissions === null), where, "needs exactly one of `role` and `permissions`")
  return {
    id: bindingId,
    who: text(o.who, `${where}.who`),
    role: role === null ? null : text(role, `${where}.role`),
    permissions: permissions === null ? null : permissionList(permissions, `${where}.permissions`),
    on: text(o.on, `${where}.on`),
    effect: o.effect === undefined ? "allow" : oneOf(o.effect, `${where}.effect`, ["allow", "deny"] as const),
    until: (o.until ?? null) === null ? null : timestamp(o.until, `${where}.until`),
    when: (o.when ?? null) === null ? null : parseWhen(o.when, `${where}.when`),
    given_by: text(o.given_by, `${where}.given_by`),
    given_at: timestamp(o.given_at, `${where}.given_at`),
    origin: oneOf(o.origin, `${where}.origin`, BINDING_ORIGINS),
  }
}

/** One binding-shaped value, or `undefined` when it is not well formed. */
export function parseBinding(raw: unknown): Binding | undefined {
  try {
    return parseBindingAt(raw, "binding")
  } catch {
    return undefined
  }
}

function parseRole(raw: unknown, where: string): Role {
  const o = record(raw, where, ["id", "title", "source", "defined_on", "permissions"])
  const roleId = ref(o.id, `${where}.id`, ["role"])
  const source = oneOf(o.source, `${where}.source`, ROLE_SOURCES)
  // The owner holds everything: a list under that id would be silently ignored.
  check(roleId !== "role://owner", `${where}.id`, "is reserved")
  check(source === "base" || (roleId !== "role://editor" && roleId !== "role://viewer"), `${where}.id`, "is reserved for a base role")
  return {
    id: roleId,
    title: text(o.title, `${where}.title`),
    source,
    defined_on: text(o.defined_on, `${where}.defined_on`),
    permissions: permissionList(o.permissions, `${where}.permissions`),
  }
}

function parseGroup(raw: unknown, where: string): Group {
  const o = record(raw, where, ["id", "defined_on", "members", "rule", "open"])
  let rule: Group["rule"] = null
  if ((o.rule ?? null) !== null) {
    const r = record(o.rule, `${where}.rule`, ["source", "ref"])
    rule = { source: text(r.source, `${where}.rule.source`), ref: text(r.ref, `${where}.rule.ref`) }
  }
  check(typeof o.open === "boolean", `${where}.open`, "is not true or false")
  return {
    id: ref(o.id, `${where}.id`, ["group"]),
    defined_on: text(o.defined_on, `${where}.defined_on`),
    members: list(o.members, `${where}.members`, MAX_PERSONS).map(m => ref(m, `${where}.members`, ["user"])),
    rule,
    open: o.open,
  }
}

function parseAgent(raw: unknown, where: string): Agent {
  const o = record(raw, where, ["id", "serves", "started_by"])
  const actors = ["user", "session", "operator"]
  return {
    id: ref(o.id, `${where}.id`, ["session", "operator"]),
    serves: o.serves === null ? null : ref(o.serves, `${where}.serves`, actors),
    started_by: ref(o.started_by, `${where}.started_by`, actors),
  }
}

function unique(values: readonly string[], where: string, what: string): void {
  check(new Set(values).size === values.length, where, `holds a duplicate ${what}`)
}

function parseEnvelope(raw: unknown): AccessRegistry {
  const o = record(raw, "registry", ["version", "revision", "persons", "bindings", "roles", "groups", "agents"])
  check(o.version === 1, "version", "is not 1")
  check(Number.isSafeInteger(o.revision) && (o.revision as number) >= 0, "revision", "is not a non-negative integer")
  const persons = list(o.persons, "persons", MAX_PERSONS).map((p, n) => parsePerson(p, `persons[${n}]`, n === 0))
  const bindings = list(o.bindings, "bindings", MAX_BINDINGS).map((b, n) => parseBindingAt(b, `bindings[${n}]`))
  const roles = list(o.roles, "roles", MAX_LIST).map((r, n) => parseRole(r, `roles[${n}]`))
  const groups = list(o.groups, "groups", MAX_LIST).map((g, n) => parseGroup(g, `groups[${n}]`))
  const agents = list(o.agents, "agents", MAX_BINDINGS).map((a, n) => parseAgent(a, `agents[${n}]`))
  for (const [where, records] of Object.entries({ persons, bindings, roles, groups, agents })) {
    unique(records.map(r => r.id), where, "id")
  }
  unique(persons.flatMap(p => p.identities.map(i => JSON.stringify([i.provider, i.subject]))), "persons", "identity")
  return { version: 1, revision: o.revision as number, persons, bindings, roles, groups, agents }
}

/** The registry a parsed JSON value holds, or why it is refused (positions and rules only, never a value). Never throws. */
export function parseRegistry(raw: unknown): { registry: AccessRegistry } | { reason: string } {
  try {
    return { registry: parseEnvelope(raw) }
  } catch (err) {
    return { reason: err instanceof Invalid ? err.message : "the registry cannot be read" }
  }
}
