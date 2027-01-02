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
import { AccessWriteError, withAccessLock, type RegistryChange } from "../write.js"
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

const TERMINAL: TerminalProof = { sessionId: "", interactive: true, credential: "valid" }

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
})

const consentFor = (card: SpeakCard, proof: TerminalProof = TERMINAL, typed = "yes") => {
  const answer = ownerConsent(proof, typed, card)
  if (!("consent" in answer)) throw new Error(`refused: ${answer.refused}`)
  return answer.consent
}

describe("the owner's yes", () => {
  it("is never an agent, a session, a pipe or a missing credential", () => {
    expect(notTheOperator(TERMINAL)).toBeUndefined()
    expect(notTheOperator({ ...TERMINAL, sessionId: "sess_1" })).toMatch(/refused inside an agent session/)
    expect(notTheOperator({ ...TERMINAL, interactive: false })).toMatch(/needs a real terminal/)
    expect(notTheOperator({ ...TERMINAL, credential: "missing" })).toMatch(/no valid operator credential/)
  })

  it("is not a text either", async () => {
    await create()
    const card = await plan("grant")
    for (const typed of ["", "y", "YES", "no", "the owner agrees"]) {
      expect(ownerConsent(TERMINAL, typed, card)).toMatchObject({ refused: expect.stringMatching(/nothing was changed/) })
    }
    expect(ownerConsent({ ...TERMINAL, sessionId: "sess_1" }, "yes", card)).toMatchObject({
      refused: expect.stringMatching(/refused inside an agent session/),
    })
    expect(ownerConsent(TERMINAL, "yes", card)).toHaveProperty("consent")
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
