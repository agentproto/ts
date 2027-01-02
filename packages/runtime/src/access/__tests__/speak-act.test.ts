import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MACHINE_SUBJECT } from "../evaluated.js"
import type { AccessRegistry } from "../format.js"
import { readAccessJournal } from "../journal.js"
import { readAccessRegistry } from "../read.js"
import { encodeResource } from "../resource-path.js"
import { SPEAK_PERMISSION, speak } from "../speak.js"
import { AccessWriteError, withAccessLock, type LockedAccess, type RegistryChange } from "../write.js"
import { notTheOperator, ownerConsent, speakCard, writeSpeak, type SpeakCard, type TerminalProof } from "../speak-act.js"
import { binding, identity, person } from "./fixtures.js"

const NOW = new Date("2026-06-15T12:00:00Z")
const COACH = encodeResource({ kind: "agent", agent: "coach" })
const AT = NOW.toISOString()
const machine = identity(MACHINE_SUBJECT, { provider: "machine" })

/** Ada owns the host through this machine; Bob is reachable through two channels and holds nothing yet. */
const first: RegistryChange = current => ({
  ...current,
  persons: [
    person("ada", { identities: [machine, identity("111")] }),
    person("bob", {
      name: "Bob",
      identities: [identity("222"), identity("222", { provider: "device" })],
    }),
  ],
  bindings: [binding("own")],
})

const TERMINAL: TerminalProof = { session: false, daemon: false, interactive: true, credential: "valid" }

let previousHome: string | undefined
let home: string

beforeEach(() => {
  previousHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "access-speak-"))
  process.env.AGENTPROTO_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const create = () => withAccessLock(a => a.create(first, { act: "test", via: "machine", now: NOW }), { replaceDirectory: true })

const registry = async (): Promise<AccessRegistry> => {
  const read = await readAccessRegistry()
  if (read.state !== "ok") throw new Error(`registry ${read.state}`)
  return read.registry
}

const plan = async (act: "grant" | "revoke", who = "bob", agent = "coach"): Promise<SpeakCard> => {
  const planned = speakCard(await registry(), { act, person: who, agent, givenBy: "user://ada", now: NOW })
  if (!("card" in planned)) throw new Error(`refused: ${planned.refused}`)
  return planned.card
}

describe("the act, exactly", () => {
  beforeEach(create)

  it("names the person, the agent and the right it gives", async () => {
    const card = await plan("grant")
    expect(card).toMatchObject({
      act: "grant",
      person: "bob",
      personName: "Bob",
      agent: "coach",
      permission: SPEAK_PERMISSION,
      path: COACH,
      givenBy: "user://ada",
    })
    expect(card.bindingIds).toHaveLength(1)
    expect(card.bindingIds[0]).toMatch(/^bnd_[0-9a-f]{12}$/)
  })

  it("refuses a person who is not on record, and an agent id no path can name", async () => {
    const current = await registry()
    expect(speakCard(current, { act: "grant", person: "nobody", agent: "coach", givenBy: "user://ada", now: NOW })).toMatchObject({
      refused: expect.stringMatching(/no person "nobody"/),
    })
    expect(speakCard(current, { act: "grant", person: "bob", agent: "..", givenBy: "user://ada", now: NOW })).toMatchObject({
      refused: expect.stringMatching(/not an agent id/),
    })
  })

  it("refuses a line that already says it, and a disabled person", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const again = speakCard(await registry(), { act: "grant", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(again).toMatchObject({ refused: expect.stringMatching(/already speaks/) })

    const off = await withAccessLock(a =>
      a.write(c => ({ ...c, persons: c.persons.map(p => (p.id === "bob" ? { ...p, state: "disabled" as const } : p)) }), {
        act: "disable",
        via: "machine",
        now: NOW,
      }),
    )
    expect(off.registry.persons[1]!.state).toBe("disabled")
    expect(speakCard(off.registry, { act: "grant", person: "bob", agent: "nurse", givenBy: "user://ada", now: NOW })).toMatchObject({
      refused: expect.stringMatching(/disabled/),
    })
    // Taking a right away from a disabled person is not refused: it only closes.
    expect(speakCard(off.registry, { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })).toMatchObject({
      card: { bindingIds: granted.bindingIds },
    })
  })

  it("takes away the lines it names, and refuses when there is none", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const card = await plan("revoke")
    expect(card.bindingIds).toEqual(granted.bindingIds)
    expect(speakCard(await registry(), { act: "revoke", person: "bob", agent: "nurse", givenBy: "user://ada", now: NOW })).toMatchObject({
      refused: expect.stringMatching(/nothing to take away/),
    })
  })

  it("refuses to take a line away while a role on the host still speaks for them", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    // A role on the whole host answers yes for every agent, so the line taken away decides nothing.
    const role = binding("role-host", { who: "user://bob" })
    await withAccessLock(a => a.write(c => ({ ...c, bindings: [...c.bindings, role] }), { act: "role", via: "machine", now: NOW }))
    const refused = speakCard(await registry(), { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(refused).toMatchObject({ refused: expect.stringMatching(/binding role-host/) })
    expect("refused" in refused && refused.refused).toMatch(/role:\/\/owner/)
    expect("refused" in refused && refused.refused).not.toMatch(/may no longer speak/)
    // The direct line still gives the agent: removing the other one is not the end of it.
    expect("refused" in refused && refused.refused).toMatch(/agentproto access remove role-host/)
    expect("refused" in refused && refused.refused).toMatch(/then run this revoke again/)
  })

  it("refuses to take a line away while a role on the agent itself says it", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const role = binding("role-coach", { who: "user://bob", on: COACH })
    await withAccessLock(a => a.write(c => ({ ...c, bindings: [...c.bindings, role] }), { act: "role", via: "machine", now: NOW }))
    const refused = speakCard(await registry(), { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(refused).toMatchObject({ refused: expect.stringMatching(/binding role-coach/) })
  })

  it("removes the line while every account is suspended, and says what would bring it back", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const role = binding("role-host", { who: "user://bob" })
    await withAccessLock(a =>
      a.write(
        c => ({
          ...c,
          bindings: [...c.bindings, role],
          persons: c.persons.map(p => (p.id === "bob" ? { ...p, identities: p.identities.map(i => ({ ...i, state: "suspended" as const })) } : p)),
        }),
        { act: "suspend", via: "machine", now: NOW },
      ),
    )
    const planned = speakCard(await registry(), { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(planned).toMatchObject({ card: { act: "revoke", bindingIds: granted.bindingIds } })
    expect("note" in planned && planned.note).toMatch(/binding role-host/)
    expect("note" in planned && planned.note).toMatch(/only held back/)
  })

  it("removes the line while the person is disabled, and says what would bring it back", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const role = binding("role-host", { who: "user://bob" })
    await withAccessLock(a =>
      a.write(
        c => ({ ...c, bindings: [...c.bindings, role], persons: c.persons.map(p => (p.id === "bob" ? { ...p, state: "disabled" as const } : p)) }),
        { act: "disable", via: "machine", now: NOW },
      ),
    )
    const planned = speakCard(await registry(), { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(planned).toMatchObject({ card: { act: "revoke" } })
    expect("note" in planned && planned.note).toMatch(/binding role-host/)
  })

  it("says what a deny that ends holds back, and nothing for a deny that stays", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const now = await registry()
    const withDeny = (until: string | null) => ({
      ...now,
      bindings: [...now.bindings, binding("role-host", { who: "user://bob" }), binding("deny-host", { who: "user://bob", effect: "deny", until })],
    })
    const revoke = (r: AccessRegistry) => speakCard(r, { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(revoke(withDeny("2026-06-16T12:00:00Z"))).toMatchObject({ card: { act: "revoke" }, note: expect.stringMatching(/binding role-host/) })
    expect(revoke(withDeny(null))).not.toHaveProperty("note")
  })

  it("names every line held back when there is no direct line to remove", async () => {
    const now = await registry()
    const held = {
      ...now,
      bindings: [...now.bindings, binding("role-host", { who: "user://bob" }), binding("speak-nurse", { who: "user://bob", permissions: [SPEAK_PERMISSION], on: encodeResource({ kind: "agent", agent: "nurse" }) }), binding("deny-host", { who: "user://bob", effect: "deny", until: "2026-06-16T12:00:00Z" })],
      persons: now.persons.map(p => (p.id === "bob" ? { ...p, state: "disabled" as const } : p)),
    }
    const refused = speakCard(held, { act: "revoke", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(refused).toMatchObject({ refused: expect.stringMatching(/today\. binding role-host/) })
    // The line on another agent says nothing of this one.
    expect("refused" in refused && refused.refused).not.toMatch(/speak-nurse/)
  })

  it("names the line that gives the agent when that line is above it", async () => {
    // Ada reaches any agent through her owner line: taking "coach" away from her has nothing to remove.
    const refused = speakCard(await registry(), { act: "revoke", person: "ada", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(refused).toMatchObject({ refused: expect.stringMatching(/binding own/) })
    expect("refused" in refused && refused.refused).not.toMatch(/does not speak/)
  })

  it("gives the line again over one that has expired", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    await withAccessLock(a =>
      a.write(c => ({ ...c, bindings: c.bindings.map(b => (b.id === granted.bindingIds[0] ? { ...b, until: "2026-06-01T00:00:00Z" } : b)) }), {
        act: "expire",
        via: "machine",
        now: NOW,
      }),
    )
    const again = speakCard(await registry(), { act: "grant", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(again).toMatchObject({ card: { act: "grant", person: "bob" } })
    expect("card" in again && again.card.bindingIds).not.toEqual(granted.bindingIds)
  })

  it("refuses a line a deny would swallow, and names the deny", async () => {
    const deny = binding("no", { who: "user://bob", permissions: [SPEAK_PERMISSION], on: COACH, effect: "deny" })
    await withAccessLock(a => a.write(c => ({ ...c, bindings: [...c.bindings, deny] }), { act: "deny", via: "machine", now: NOW }))
    const refused = speakCard(await registry(), { act: "grant", person: "bob", agent: "coach", givenBy: "user://ada", now: NOW })
    expect(refused).toMatchObject({ refused: expect.stringMatching(/binding no/) })
    expect("refused" in refused && refused.refused).toMatch(/change nothing/)
  })
})


const consentFor = (card: SpeakCard, proof: TerminalProof = TERMINAL, typed = "yes") => {
  const answer = ownerConsent(proof, typed, card)
  if (!("consent" in answer)) throw new Error(`refused: ${answer.refused}`)
  return answer.consent
}

describe("the owner's yes", () => {
  it("refuses a session, a process a daemon started, a pipe and a missing credential", () => {
    expect(notTheOperator(TERMINAL)).toBeUndefined()
    expect(notTheOperator({ ...TERMINAL, session: true })).toMatch(/refused inside an agent session/)
    expect(notTheOperator({ ...TERMINAL, daemon: true })).toMatch(/refused inside an agent session/)
    expect(notTheOperator({ ...TERMINAL, interactive: false })).toMatch(/needs a real terminal/)
    expect(notTheOperator({ ...TERMINAL, credential: "missing" })).toMatch(/no valid operator credential/)
  })

  it("is a typed yes, and nothing else", async () => {
    await create()
    const card = await plan("grant")
    for (const typed of ["", "y", "YES", "no", "the owner agrees"]) {
      expect(ownerConsent(TERMINAL, typed, card)).toMatchObject({ refused: expect.stringMatching(/nothing was changed/) })
    }
    expect(ownerConsent({ ...TERMINAL, session: true }, "yes", card)).toMatchObject({
      refused: expect.stringMatching(/refused inside an agent session/),
    })
    expect(ownerConsent(TERMINAL, "yes", card)).toHaveProperty("consent")
  })

  it("covers the name shown and who gave it, as well as the act", async () => {
    await create()
    const card = await plan("grant")
    const consent = consentFor(card)
    for (const changed of [
      { ...card, personName: "Someone Else" },
      { ...card, givenBy: "user://someone" },
      { ...card, givenAt: "2026-06-15T12:00:01.000Z" },
    ]) {
      await expect(withAccessLock(a => writeSpeak(a, changed, consent, { now: NOW }))).rejects.toMatchObject({ code: "refused" })
    }
    expect((await registry()).bindings).toHaveLength(1)
  })

  it("writes the copy it verified, whatever happens to the card afterwards", async () => {
    await create()
    const card = await plan("grant")
    const consent = consentFor(card)
    const start = await registry()
    let built: AccessRegistry | undefined
    // What the review of a card older than the file exploited: the write reads the card again after a wait.
    const slow = {
      async write(change: RegistryChange) {
        await new Promise(done => setTimeout(done, 20))
        built = change(structuredClone(start) as AccessRegistry)
        return { registry: built, ids: [] }
      },
    } as unknown as LockedAccess
    const pending = writeSpeak(slow, card, consent)
    card.person = "ada"
    card.agent = "nurse"
    card.path = encodeResource({ kind: "agent", agent: "nurse" })
    await pending
    expect(built!.bindings.find(b => b.id === card.bindingIds[0])).toMatchObject({ who: "user://bob", on: COACH })
    expect(built!.bindings.some(b => b.on === "host/agents/nurse")).toBe(false)
  })

  it("names the one act it was given for", async () => {
    await create()
    const card = await plan("grant")
    const consent = consentFor(card)
    const other = { ...card, agent: "nurse", path: encodeResource({ kind: "agent", agent: "nurse" }) }
    const before = (await registry()).revision
    await expect(withAccessLock(a => writeSpeak(a, other, consent, { now: NOW }))).rejects.toBeInstanceOf(AccessWriteError)
    expect((await registry()).revision).toBe(before)
  })
})

describe("writing it", () => {
  beforeEach(create)

  it("adds the line, and the read says yes on it", async () => {
    const card = await plan("grant")
    const done = await withAccessLock(a => writeSpeak(a, card, consentFor(card), { now: NOW }))
    expect(done.ids).toEqual([card.bindingIds[0]])
    const read = await readAccessRegistry()
    for (const provider of ["telegram", "device"] as const) {
      expect(speak({ registry: read, person: "bob", identity: { provider, subject: "222" }, agent: "coach", context: { now: NOW } })).toMatchObject({
        allow: true,
        bindingId: card.bindingIds[0],
      })
    }
    expect(readAccessJournal().last).toMatchObject({ act: "speak-grant", via: "machine" })
  })

  it("cannot be written twice on the same yes, nor on a registry that moved", async () => {
    const card = await plan("grant")
    const consent = consentFor(card)
    await withAccessLock(a => writeSpeak(a, card, consent, { now: NOW }))
    await expect(withAccessLock(a => writeSpeak(a, card, consent, { now: NOW }))).rejects.toMatchObject({ code: "changed" })
  })

  it("takes the right away, and the next read says no", async () => {
    const granted = await plan("grant")
    await withAccessLock(a => writeSpeak(a, granted, consentFor(granted), { now: NOW }))
    const card = await plan("revoke")
    await withAccessLock(a => writeSpeak(a, card, consentFor(card), { now: NOW }))
    expect(speak({ registry: await readAccessRegistry(), person: "bob", identity: { provider: "telegram", subject: "222" }, agent: "coach", context: { now: NOW } })).toMatchObject({
      allow: false,
      reason: "no-line",
    })
    expect(readAccessJournal().last?.act).toBe("speak-revoke")
  })

  it("leaves the owner's own way in alone", async () => {
    const card = await plan("grant")
    await withAccessLock(a => writeSpeak(a, card, consentFor(card), { now: NOW }))
    expect(speak({ registry: await readAccessRegistry(), person: "ada", identity: { provider: "machine", subject: MACHINE_SUBJECT }, agent: "coach", context: { now: NOW } })).toMatchObject({
      allow: true,
      bindingId: "own",
    })
  })
})

describe("the plan is a value", () => {
  it("carries nothing it needs a function for", async () => {
    await create()
    const card = await plan("grant")
    expect(JSON.parse(JSON.stringify(card))).toEqual(card)
    expect(card).not.toHaveProperty("change")
    expect(Object.keys(card).sort()).toEqual(
      ["act", "agent", "bindingIds", "givenAt", "givenBy", "path", "permission", "person", "personName", "shown"].sort(),
    )
    expect(card.givenAt).toBe(AT)
  })
})
