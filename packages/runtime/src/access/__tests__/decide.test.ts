import { RENAMED_APPS } from "@agentproto/apps"
import { describe, expect, it } from "vitest"
import { decide, explain, isAllowedDecision, type AccessReason, type AccessRequest } from "../decide.js"
import { UNDECLARED_PERMISSION, type Binding, type Person } from "../format.js"
import { resolveIdentity } from "../identity.js"
import { registryRead, type RegistryRead } from "../read.js"
import { encodeResource } from "../resource-path.js"
import { binding, identity, person, raw } from "./fixtures.js"

const NOW = new Date("2026-06-15T12:00:00Z")
const app = (id: string) => encodeResource({ kind: "app", app: id })
const NOTES = app("@scope/notes")
const tool = encodeResource({ kind: "app-tool", app: "@scope/notes", tool: "send" })
const data = encodeResource({ kind: "app-data", app: "@scope/notes", part: "drafts" })

const PERSONS = [
  person("ada", { identities: [identity("subject-ada"), identity("subject-ada", { provider: "carrier-pigeon" })] }),
  person("bob"),
]

const read = (bindings: Binding[], persons: Person[] = PERSONS): RegistryRead => {
  const result = registryRead(raw({ bindings, persons }))
  expect(result.state).toBe("ok")
  return result
}

const request = (bindings: Binding[], more: Partial<AccessRequest> = {}): AccessRequest => ({
  registry: read(bindings),
  identity: { provider: "telegram", subject: "subject-ada" },
  permission: "app.data.read",
  resource: NOTES,
  context: { now: NOW },
  agent: null,
  ...more,
})

const reader = { permissions: ["app.data.read"] }
const owner = binding("own")
const deny = (more: Partial<Binding> = {}) => binding("no", { effect: "deny", ...more })

interface Case {
  name: string
  bindings: Binding[]
  ask?: Partial<AccessRequest>
  expect: [allow: boolean, reason: AccessReason, bindingId?: string]
}

const ALLOWED: Case["expect"] = [true, "allowed", "own"]
const NONE: Case["expect"] = [false, "no-grant"]
const DENIED: Case["expect"] = [false, "denied-by-binding", "no"]
const ADA_EXCEPT = (more: Partial<Binding>) => [owner, deny(more)]
const bob = { provider: "telegram", subject: "subject-bob" }
/** Ada through an adapter no condition can name: the provider is the channel. */
const unknownChannel = { identity: { provider: "carrier-pigeon", subject: "subject-ada" } }

const CASES: Case[] = [
  // identity x resource x permission
  { name: "owner of the host", bindings: [owner], expect: ALLOWED },
  { name: "owner holds the permission of an undeclared tool", bindings: [owner], ask: { permission: UNDECLARED_PERMISSION, resource: tool }, expect: ALLOWED },
  { name: "owner does not own another root", bindings: [owner], ask: { resource: "space/shared" }, expect: NONE },
  { name: "another person", bindings: [owner], ask: { identity: bob }, expect: NONE },
  { name: "unknown identity", bindings: [owner], ask: { identity: { provider: "telegram", subject: "000" } }, expect: NONE },
  { name: "same subject, other provider", bindings: [owner], ask: { identity: { provider: "device", subject: "subject-ada" } }, expect: NONE },
  { name: "subject compared exactly", bindings: [owner], ask: { identity: { provider: "telegram", subject: "SUBJECT-ADA" } }, expect: NONE },
  { name: "listed permission", bindings: [binding("own", reader)], expect: ALLOWED },
  { name: "unlisted permission", bindings: [binding("own", reader)], ask: { permission: "app.data.write" }, expect: NONE },
  { name: "a list never holds the undeclared tool", bindings: [binding("own", reader)], ask: { permission: UNDECLARED_PERMISSION }, expect: NONE },
  { name: "inherited by an app's data", bindings: [binding("own", { on: NOTES })], ask: { resource: data }, expect: ALLOWED },
  { name: "inherited by an app's tool", bindings: [binding("own", { on: NOTES })], ask: { resource: tool }, expect: ALLOWED },
  { name: "not inherited upwards", bindings: [binding("own", { on: data })], expect: NONE },
  { name: "not by a longer name", bindings: [binding("own", { on: app("a") })], ask: { resource: app("ab") }, expect: NONE },
  { name: "a space and what it covers", bindings: [binding("own", { on: "space/shared" })], ask: { resource: "space/shared" }, expect: ALLOWED },

  // deny over allow, at every level
  { name: "deny on the host, allow on the tool", bindings: [binding("own", { on: tool }), deny()], ask: { resource: tool }, expect: DENIED },
  { name: "deny on the app, allow on the host", bindings: ADA_EXCEPT({ on: NOTES }), ask: { resource: data }, expect: DENIED },
  { name: "deny on the resource itself", bindings: ADA_EXCEPT({ on: NOTES }), expect: DENIED },
  { name: "deny below does not reach up", bindings: ADA_EXCEPT({ on: tool }), expect: ALLOWED },
  { name: "deny of one permission leaves the others", bindings: ADA_EXCEPT({ permissions: ["app.data.write"], role: null }), expect: ALLOWED },
  { name: "deny of another person", bindings: ADA_EXCEPT({ who: "user://bob" }), expect: ALLOWED },
  { name: "deny to everyone", bindings: ADA_EXCEPT({ who: "public://all" }), expect: DENIED },
  { name: "deny to everyone proved", bindings: ADA_EXCEPT({ who: "public://authenticated" }), expect: DENIED },
  { name: "deny to a session", bindings: ADA_EXCEPT({ who: "session://s1" }), expect: ALLOWED },
  { name: "deny to an operator", bindings: ADA_EXCEPT({ who: "operator://o1" }), expect: ALLOWED },
  { name: "deny to an app", bindings: ADA_EXCEPT({ who: "app://%40scope%2Fnotes" }), expect: ALLOWED },
  { name: "deny on a folder covers what is below", bindings: ADA_EXCEPT({ on: "host/folders/f" }), ask: { resource: "host/folders/f/sub/a.txt" }, expect: DENIED },
  { name: "deny below a folder does not reach a sibling", bindings: ADA_EXCEPT({ on: "host/folders/f/sub" }), ask: { resource: "host/folders/f/subway" }, expect: ALLOWED },
  { name: "host does not reach a space's sessions", bindings: [owner], ask: { resource: "space/s/sessions/1" }, expect: NONE },
  { name: "a space covers its memory", bindings: [binding("own", { on: "space/s" })], ask: { resource: "space/s/data/memory" }, expect: ALLOWED },

  // until
  { name: "allow not yet expired", bindings: [binding("own", { until: "2026-06-15T12:00:01Z" })], expect: ALLOWED },
  { name: "allow expired", bindings: [binding("own", { until: "2026-06-15T12:00:00Z" })], expect: [false, "condition-not-met"] },
  { name: "deny expired", bindings: ADA_EXCEPT({ until: "2026-06-15T13:00:00+02:00" }), expect: ALLOWED },

  // when.channel
  { name: "allow on a listed channel", bindings: [binding("own", { when: { channel: ["telegram"] } })], expect: ALLOWED },
  { name: "allow on another channel", bindings: [binding("own", { when: { channel: ["device"] } })], expect: [false, "condition-not-met"] },
  { name: "allow on a channel not excluded", bindings: [binding("own", { when: { channel: { not: ["machine"] } } })], expect: ALLOWED },
  { name: "allow on an excluded channel", bindings: [binding("own", { when: { channel: { not: ["telegram"] } } })], expect: [false, "condition-not-met"] },
  { name: "unknown channel: listed allow", bindings: [binding("own", { when: { channel: ["telegram"] } })], ask: unknownChannel, expect: [false, "condition-not-met"] },
  { name: "unknown channel: negated allow", bindings: [binding("own", { when: { channel: { not: ["machine"] } } })], ask: unknownChannel, expect: [false, "condition-not-met"] },
  { name: "unknown channel: listed deny", bindings: ADA_EXCEPT({ when: { channel: ["machine"] } }), ask: unknownChannel, expect: DENIED },
  { name: "unknown channel: negated deny", bindings: ADA_EXCEPT({ when: { channel: { not: ["telegram"] } } }), ask: unknownChannel, expect: DENIED },
  { name: "deny on a channel not in use", bindings: ADA_EXCEPT({ when: { channel: ["machine"] } }), expect: ALLOWED },

  // a broken deny
  ...[{ weather: "rain" }, { hours: "00:00-01:00" }, { identity_origin: "proved" }].map((unread): Case => ({
    name: `deny with unread ${Object.keys(unread)[0]} applies on any channel`,
    bindings: ADA_EXCEPT({ when: { channel: ["machine"], ...unread } }),
    expect: [false, "denied-unevaluated", "no"],
  })),
  { name: "deny with an unread role keeps its channel", bindings: ADA_EXCEPT({ role: "role://viewer", when: { channel: ["machine"] } }), expect: ALLOWED },
  { name: "broken deny, until passed", bindings: ADA_EXCEPT({ role: "role://viewer", until: "2026-01-01T00:00:00Z" }), expect: ALLOWED },
]

/** Each form this version does not evaluate: as an allow it grants nothing, as a deny it is read as matching. */
const UNEVALUATED: Array<[name: string, part: Partial<Binding>]> = [
  ["another base role", { role: "role://viewer" }],
  ["an unknown role", { role: "role://custom/gone" }],
  ["a group", { who: "group://friends" }],
  ["a person not on record", { who: "user://ghost" }],
  ["an unknown principal scheme", { who: "bot://b1" }],
  ["a scheme as long as user, before a person on record", { who: "abcd://ada" }],
  ["when.identity_origin", { when: { identity_origin: "proved" } }],
  ["when.hours", { when: { hours: "00:00-23:59" } }],
  ["an unknown when key", { when: { weather: "rain" } }],
  ["an unknown channel name", { when: { channel: ["carrier-pigeon"] } }],
  ["a path that is not one", { on: "host/apps/@scope/notes" }],
  ["an app spelled another way", { who: "app://@scope/notes" }],
]
/** Evaluated for a deny, not for an allow. */
const ALLOW_ONLY: Array<[name: string, part: Partial<Binding>]> = [
  ["public://all", { who: "public://all" }],
  ["public://authenticated", { who: "public://authenticated" }],
  ["a session", { who: "session://s1" }],
  ["an operator", { who: "operator://o1" }],
  ["an app", { who: "app://%40scope%2Fnotes" }],
]

for (const [name, part] of [...UNEVALUATED, ...ALLOW_ONLY]) {
  // A dangling person matches nobody, so it is no reason to speak of.
  const expected: Case["expect"] = part.who === "user://ghost" ? NONE : [false, "not-evaluated", "own"]
  CASES.push({ name: `allow with ${name}`, bindings: [binding("own", part)], expect: expected })
}
for (const [name, part] of UNEVALUATED) {
  CASES.push({ name: `deny with ${name}`, bindings: ADA_EXCEPT(part), expect: [false, "denied-unevaluated", "no"] })
}

describe("decide", () => {
  it.each(CASES)("$name", c => {
    const d = decide(request(c.bindings, c.ask))
    expect([d.allow, d.reason, d.bindingId]).toEqual([c.expect[0], c.expect[1], c.expect[2]])
  })

  it("names a fully evaluated deny before an unevaluated one", () => {
    const d = decide(request([owner, deny({ role: "role://viewer" }), binding("clean", { effect: "deny" })]))
    expect([d.reason, d.bindingId]).toEqual(["denied-by-binding", "clean"])
  })

  it("does not speak of an unevaluated allow when a real one applies", () => {
    expect(decide(request([binding("x", { role: "role://viewer" }), owner])).bindingId).toBe("own")
  })

  it("denies a disabled person, even an owner", () => {
    const persons = [person("ada", { state: "disabled" })]
    const d = decide(request([], { registry: read([owner], persons) }))
    expect([d.allow, d.reason]).toEqual([false, "person-disabled"])
  })

  it("gives a suspended identity nothing of its person, while another still works", () => {
    const persons = [person("ada", { identities: [identity("subject-ada", { state: "suspended" }), identity("key", { provider: "device" })] })]
    const registry = read([owner], persons)
    expect(decide(request([], { registry })).allow).toBe(false)
    expect(decide(request([], { registry, identity: { provider: "device", subject: "key" } })).allow).toBe(true)
  })

  it("keeps every deny on a person for their suspended identity", () => {
    const persons = [person("ada", { identities: [identity("subject-ada", { state: "suspended" })] })]
    const d = decide(request([], { registry: read([owner, deny()], persons) }))
    expect([d.reason, d.bindingId]).toEqual(["denied-by-binding", "no"])
    const registry = read([owner], persons)
    if (registry.state !== "ok") throw new Error(registry.state)
    expect(resolveIdentity(registry.registry, { provider: "telegram", subject: "subject-ada" }).principals).toEqual([
      "public://authenticated",
      "public://all",
    ])
  })

  it("keeps matching everyone on a deny to a group fed by a rule, with its warning", () => {
    const group = { id: "group://g", defined_on: "host", members: [], rule: { source: "audience", ref: "list" }, open: true }
    const registry = registryRead(raw({ groups: [group], bindings: [owner, deny({ who: "group://g" })] }))
    expect(registry).toMatchObject({ warnings: ["binding no: who not evaluated; deny blocks everyone"] })
    expect(decide(request([], { registry })).reason).toBe("denied-unevaluated")
  })

  it("blocks only what a deny lists, and everything when its role cannot be resolved", () => {
    const listed = [owner, deny({ role: null, permissions: ["app.data.write"], on: NOTES })]
    expect(decide(request(listed, { permission: "app.data.write" })).reason).toBe("denied-by-binding")
    expect(decide(request(listed)).allow).toBe(true)
    const unknown = [owner, deny({ role: "role://custom/gone", on: NOTES })]
    for (const permission of ["app.data.read", "app.data.write", UNDECLARED_PERMISSION]) {
      expect(decide(request(unknown, { permission })).reason).toBe("denied-unevaluated")
    }
  })

  it.each(["session://s1", "operator://o1", "app://%40scope%2Fnotes"])("accepts a deny naming %s, with no warning", who => {
    const registry = read([owner, deny({ who })])
    expect(registry).toMatchObject({ warnings: [] })
    expect(decide(request([], { registry })).allow).toBe(true)
  })

  it("denies a request made by an agent", () => {
    for (const more of [{ agent: "session://s1" }, { identity: { provider: "agent-key", subject: "subject-ada" } }]) {
      expect(decide(request([owner], more)).reason).toBe("agent-not-evaluated")
    }
  })

  it("applies host denies, and refuses anything else passed as one", () => {
    expect(decide(request([owner], { extraDenies: [deny()] })).reason).toBe("denied-by-binding")
    for (const extra of [binding("x"), { ...deny(), surprise: 1 }, null]) {
      const d = decide(request([owner], { extraDenies: [extra as Binding] }))
      expect([d.allow, d.reason]).toEqual([false, "invalid-request"])
    }
  })

  it("denies a missing or invalid registry, each with its own reason, whoever asks", () => {
    const states: Array<[RegistryRead, AccessReason]> = [
      [{ state: "missing", message: "x" }, "registry-missing"],
      [{ state: "invalid", reason: "x", message: "x" }, "registry-invalid"],
    ]
    for (const [registry, reason] of states) {
      for (const who of [{ provider: "telegram", subject: "000" }, { provider: "machine", subject: "local" }]) {
        const d = decide(request([], { registry, identity: who, }))
        expect([d.allow, d.reason]).toEqual([false, reason])
      }
    }
  })

  it("lets a public deny close an app to its owner away from the machine, not on it", () => {
    const closed = deny({ who: "public://all", on: NOTES, when: { channel: { not: ["machine"] } } })
    const persons = [person("ada", { identities: [identity("subject-ada"), identity("self", { provider: "machine" })] })]
    const registry = read([owner, closed], persons)
    const remote = decide(request([], { registry }))
    expect([remote.allow, remote.reason, remote.bindingId]).toEqual([false, "denied-by-binding", "no"])
    const local = decide(request([], { registry, identity: { provider: "machine", subject: "self" } }))
    expect([local.allow, local.bindingId]).toEqual([true, "own"])
  })

  it("resolves a person to themselves, their groups and the public", () => {
    const group = (id: string, members: string[]) => ({ id, defined_on: "host", members, open: false })
    const result = registryRead(raw({ groups: [group("group://in", ["user://ada"]), group("group://out", ["user://bob"])] }))
    if (result.state !== "ok") throw new Error(result.state)
    expect(resolveIdentity(result.registry, { provider: "telegram", subject: "subject-ada" }).principals).toEqual([
      "user://ada",
      "group://in",
      "public://authenticated",
      "public://all",
    ])
  })

  it("reads a pending identity as an unknown one", () => {
    const persons = [person("ada", { identities: [identity("subject-ada", { state: "pending" })] })]
    const registry = read([owner], persons)
    if (registry.state !== "ok") throw new Error(registry.state)
    const who = { provider: "telegram", subject: "subject-ada" }
    expect(resolveIdentity(registry.registry, who)).toEqual(resolveIdentity(registry.registry, { ...who, subject: "000" }))
    expect(decide(request([], { registry })).reason).toBe("no-grant")
  })

  it("counts an active first identity linked by the system at once", () => {
    const persons = [person("ada", { identities: [identity("subject-ada", { origin: "linked", linked_by: "system", proved_at: null })] })]
    expect(decide(request([], { registry: read([owner], persons) })).allow).toBe(true)
  })

  it("denies a request it cannot read, and turns a thrown error into a deny", () => {
    for (const more of [
      { permission: "*" },
      { permission: "app.data.*" },
      { resource: "host/apps/*" },
      { resource: `${NOTES}/` },
      { context: { now: new Date(Number.NaN) } },
      { agent: undefined as unknown as null },
      { agent: 1 as unknown as string },
    ]) {
      expect(decide(request([owner], more)).reason).toBe("invalid-request")
    }
    const broken = { state: "ok", warnings: [] } as unknown as RegistryRead
    const d = decide(request([owner], { registry: broken }))
    expect([d.allow, d.reason]).toEqual([false, "error"])
  })

  it("lets a deny cover every id of a renamed app, and an allow only the id it names", () => {
    const [before, after] = Object.entries(RENAMED_APPS)[0]!
    for (const [written, asked] of [[before, after], [after, before]] as const) {
      const denied = decide(request(ADA_EXCEPT({ on: app(written) }), { resource: app(asked) }))
      expect([denied.reason, denied.path]).toEqual(["denied-by-binding", app(asked)])
      const other = decide(request([binding("own", { on: app(written) })], { resource: app(asked) }))
      expect([other.reason, other.path]).toEqual(["no-grant", app(asked)])
      const same = decide(request([binding("own", { on: app(written) })], { resource: app(written) }))
      expect([same.allow, same.path]).toEqual([true, app(written)])
    }
  })

  it("does not let a caller name another channel than the identity's", () => {
    const closed = deny({ who: "public://all", when: { channel: { not: ["machine"] } } })
    const claimed = { context: { now: NOW, channel: "machine" } as AccessRequest["context"] }
    expect(decide(request([owner, closed], claimed)).reason).toBe("denied-by-binding")
  })

  it("checks a decision for exactly the act it allowed", () => {
    const asked = request([owner])
    const act = { identity: asked.identity, permission: asked.permission, resource: asked.resource }
    const allowed = decide(asked)
    expect(allowed).toMatchObject({ allow: true, identity: act.identity, permission: act.permission, path: act.resource })
    expect(isAllowedDecision(allowed, act)).toBe(true)

    const denied = decide(request([]))
    const forged = [{ ...allowed }, structuredClone(allowed), { ...denied, allow: true }, Object.create(allowed), denied, null, "allow"]
    for (const value of forged) expect(isAllowedDecision(value, act)).toBe(false)
    for (const other of [
      { permission: "app.data.write" },
      { resource: data },
      { identity: { ...act.identity, subject: "subject-bob" } },
      { identity: { ...act.identity, provider: "device" } },
    ]) {
      expect(isAllowedDecision(allowed, { ...act, ...other })).toBe(false)
    }
    expect(Object.isFrozen(allowed.identity)).toBe(true)
  })

  it("explains with the same function and returns a frozen decision", () => {
    expect(explain).toBe(decide)
    expect(Object.isFrozen(decide(request([owner])))).toBe(true)
  })
})
