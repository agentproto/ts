import { describe, expect, it } from "vitest"
import { registryRead, type RegistryRead } from "../read.js"
import { encodeResource } from "../resource-path.js"
import { SPEAK_PERMISSION, speak, type SpeakRequest } from "../speak.js"
import { binding, identity, person, raw } from "./fixtures.js"

const NOW = new Date("2026-06-15T12:00:00Z")

/** The two channels every case below runs with: no decision may name one of them. */
const CHANNELS = ["telegram", "device"] as const

const COACH = encodeResource({ kind: "agent", agent: "coach" })
const NURSE = encodeResource({ kind: "agent", agent: "nurse" })

/** One person, reachable through each channel with the same account suffix. */
const withChannels = (id: string, name = "Someone") =>
  person(id, { name, identities: CHANNELS.map(channel => identity(`account-${id}`, { provider: channel })) })

const PERSONS = [withChannels("root", "Root"), withChannels("ada", "Ada"), withChannels("bob", "Ada")]

/** The person who owns this host, and no one else. */
const ownerLine = binding("own", { who: "user://root" })
/** Ada speaks to the coach, and to no other agent. */
const speaks = binding("speak", { who: "user://ada", permissions: [SPEAK_PERMISSION], on: COACH })

const read = (bindings: readonly ReturnType<typeof binding>[], persons = PERSONS): RegistryRead => {
  const result = registryRead(raw({ bindings, persons }))
  expect(result.state).toBe("ok")
  return result
}

const ask = (bindings: readonly ReturnType<typeof binding>[], more: Partial<SpeakRequest> = {}): ReturnType<typeof speak> =>
  speak({
    registry: read(bindings),
    person: "ada",
    identity: { provider: "telegram", subject: "account-ada" },
    agent: "coach",
    context: { now: NOW },
    ...more,
  })

describe("may this person speak to this agent", () => {
  it.each(CHANNELS)("answers no when no line says so, in one channel and the other (%s)", channel => {
    expect(ask([ownerLine], { identity: { provider: channel, subject: "account-ada" } })).toMatchObject({
      allow: false,
      reason: "no-line",
      records: "read",
      person: "ada",
      agent: "coach",
      path: COACH,
    })
  })

  it.each(CHANNELS)("answers yes on the line that gives it (%s)", channel => {
    expect(ask([ownerLine, speaks], { identity: { provider: channel, subject: "account-ada" } })).toEqual({
      allow: true,
      reason: "allowed",
      records: "read",
      person: "ada",
      agent: "coach",
      path: COACH,
      bindingId: "speak",
    })
  })

  it.each(CHANNELS)("judges each agent apart (%s)", channel => {
    expect(ask([ownerLine, speaks], { agent: "nurse", identity: { provider: channel, subject: "account-ada" } })).toMatchObject({
      allow: false,
      reason: "no-line",
      path: NURSE,
    })
  })

  it.each(CHANNELS)("lets the owner of the host reach an agent with no line of their own (%s)", channel => {
    expect(ask([ownerLine, speaks], { person: "root", identity: { provider: channel, subject: "account-root" } })).toMatchObject({
      allow: true,
      reason: "allowed",
      bindingId: "own",
    })
  })

  it.each(CHANNELS)("a deny wins over the line (%s)", channel => {
    const deny = binding("no", { who: "user://ada", permissions: [SPEAK_PERMISSION], on: COACH, effect: "deny" })
    expect(ask([ownerLine, speaks, deny], { identity: { provider: channel, subject: "account-ada" } })).toMatchObject({
      allow: false,
      reason: "denied-by-line",
      bindingId: "no",
    })
  })

  it.each(CHANNELS)("reads a channel condition against the channel the account proved (%s)", channel => {
    const onlyTelegram = binding("when", { who: "user://ada", permissions: [SPEAK_PERMISSION], on: COACH, when: { channel: ["telegram"] } })
    expect(ask([ownerLine, onlyTelegram], { identity: { provider: channel, subject: "account-ada" } })).toMatchObject(
      channel === "telegram" ? { allow: true, bindingId: "when" } : { allow: false, reason: "condition-not-met" },
    )
  })

  it("grants nothing on a line this version cannot read whole", () => {
    const halfRead = binding("half", { who: "user://ada", permissions: [SPEAK_PERMISSION], on: COACH, when: { hours: "09:00-17:00" } })
    expect(ask([ownerLine, halfRead])).toMatchObject({ allow: false, reason: "line-not-evaluated" })
  })

  it("answers nothing for an agent id that cannot be a path", () => {
    expect(ask([ownerLine, speaks], { agent: ".." })).toMatchObject({ allow: false, reason: "invalid-request", path: "" })
    expect(ask([ownerLine, speaks], { agent: "" })).toMatchObject({ allow: false, reason: "invalid-request" })
  })
})

describe("who is asking", () => {
  it("follows the ids, never the displayed name", () => {
    // Bob is displayed as "Ada": the answer follows the person id and the account.
    expect(ask([ownerLine, speaks], { person: "bob", identity: { provider: "telegram", subject: "account-bob" } })).toMatchObject({
      allow: false,
      reason: "no-line",
      person: "bob",
    })
    expect(ask([ownerLine, speaks], { person: "ada", identity: { provider: "telegram", subject: "account-bob" } })).toMatchObject({
      allow: false,
      reason: "identity-of-another-person",
    })
  })

  it("refuses an account the records do not hold", () => {
    expect(ask([ownerLine, speaks], { identity: { provider: "telegram", subject: "account-nobody" } })).toMatchObject({
      allow: false,
      reason: "identity-unknown",
    })
    // The same account string through another channel is another account.
    expect(ask([ownerLine, speaks], { identity: { provider: "carrier-pigeon", subject: "account-ada" } })).toMatchObject({
      allow: false,
      reason: "identity-unknown",
    })
  })

  it("refuses an account that does not hold", () => {
    const persons = [person("ada", { identities: [identity("account-ada", { state: "suspended" })] })]
    expect(ask([ownerLine, speaks], { registry: read([ownerLine, speaks], persons) })).toMatchObject({
      allow: false,
      reason: "identity-not-active",
    })
  })

  it("refuses a person who is not on record", () => {
    expect(ask([ownerLine, speaks], { person: "nobody" })).toMatchObject({ allow: false, reason: "person-unknown" })
  })

  it("refuses a disabled person", () => {
    const persons = [withChannels("root", "Root"), person("ada", { state: "disabled", identities: [identity("account-ada")] })]
    expect(ask([ownerLine, speaks], { person: "ada", registry: read([ownerLine, speaks], persons) })).toMatchObject({
      allow: false,
      reason: "person-disabled",
    })
  })
})

describe("records that cannot be read", () => {
  it("says they are missing, and refuses", () => {
    const registry: RegistryRead = { state: "missing", message: "gone" }
    expect(ask([ownerLine, speaks], { registry })).toMatchObject({ allow: false, reason: "records-missing", records: "missing" })
  })

  it("says they cannot be used, apart from a refusal", () => {
    const registry = registryRead({ version: 1, revision: -1 })
    expect(registry.state).toBe("invalid")
    expect(ask([ownerLine, speaks], { registry })).toMatchObject({
      allow: false,
      reason: "records-unreadable",
      records: "unreadable",
    })
  })

  it("never answers yes on the state alone", () => {
    expect(ask([ownerLine, speaks], { person: "root", registry: registryRead({ version: 1 }) })).toMatchObject({
      allow: false,
      reason: "records-unreadable",
      records: "unreadable",
    })
  })
})

describe("what the read is worth", () => {
  it("takes a removal into account at the next read", () => {
    expect(ask([ownerLine, speaks]).allow).toBe(true)
    expect(ask([ownerLine])).toMatchObject({ allow: false, reason: "no-line" })
  })

  it("says nothing of a person the records never held, even with an owner line bound to them", () => {
    // A line naming a person who is not on record grants nothing: it cannot be read.
    const ghost = binding("ghost", { who: "user://ghost", permissions: [SPEAK_PERMISSION], on: COACH })
    expect(ask([ownerLine, ghost], { person: "ghost", identity: { provider: "telegram", subject: "account-ghost" } })).toMatchObject({
      allow: false,
      reason: "person-unknown",
    })
  })
})
