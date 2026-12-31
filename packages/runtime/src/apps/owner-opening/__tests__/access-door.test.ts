import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { binding, identity, person, raw } from "../../../access/__tests__/fixtures.js"
import { INVALID_MESSAGE, MISSING_MESSAGE, registryRead } from "../../../access/read.js"
import { agentprotoPath } from "../../../agentproto-home.js"
import { telegramChannelAdapter } from "../../../messaging/telegram-channel-adapter.js"
import { newTestTelegramKeys, proofFields, signProof } from "../../../__tests__/helpers/telegram-ed25519-fixture.js"
import {
  judgeDoor,
  readDoorState,
  readTelegramDoorSwitch,
  SWITCH_INVALID_MESSAGE,
  USE_APP_TOOLS_PERMISSION,
  telegramDoorSwitch,
  type DoorQuestion,
  type DoorState,
} from "../access-door.js"

const APP = "@acme/notes"
const SUBJECT = "subject-ada"
const NOW = Date.parse("2027-01-01T00:00:00Z")
const owner = binding("own")

const on = (more: Record<string, unknown> = {}): DoorState => ({ switch: "registry", registry: registryRead(raw({ bindings: [owner], ...more })) })
const ask = (more: Partial<DoorQuestion> = {}): DoorQuestion => ({ subject: SUBJECT, appId: APP, closedApps: [], remoteDenied: false, isolated: false, now: NOW, ...more })

describe("access.doors.telegram: the switch", () => {
  it.each([
    ["no `access` section", undefined, "absent"],
    ["an empty section", {}, "absent"],
    ["no door", { doors: {} }, "absent"],
    ["the registry", { doors: { telegram: "registry" } }, "registry"],
    ["another word", { doors: { telegram: "Registry" } }, "invalid"],
    ["true", { doors: { telegram: true } }, "invalid"],
    ["null", { doors: { telegram: null } }, "invalid"],
    ["a null section", null, "invalid"],
    ["a string section", "registry", "invalid"],
    ["a list of doors", { doors: ["telegram"] }, "invalid"],
    ["a misspelt door", { doors: { telegarm: "registry" } }, "invalid"],
    ["a misspelt key", { door: { telegram: "registry" } }, "invalid"],
  ] as const)("reads %s as %s", (_name, access, expected) => {
    expect(telegramDoorSwitch(access)).toBe(expected)
  })

  it("reads the configuration file afresh, and a file that cannot be read is not one without a switch", async () => {
    const path = agentprotoPath("config.json")
    await mkdir(agentprotoPath(), { recursive: true })
    expect(await readTelegramDoorSwitch()).toBe("absent")
    await writeFile(path, JSON.stringify({ access: { doors: { telegram: "registry" } } }))
    expect(await readTelegramDoorSwitch()).toBe("registry")
    for (const broken of ['{"access":{"doors":{"telegram":"regis', "[]", "null"]) {
      await writeFile(path, broken)
      expect(await readTelegramDoorSwitch(), broken).toBe("invalid")
    }
    await rm(path)
    await mkdir(join(path, "a-directory"), { recursive: true })
    expect(await readTelegramDoorSwitch()).toBe("invalid")
  })

  it("closes on a reader that fails, and reads the registry only when switched on", async () => {
    let reads = 0
    const readRegistry = async () => {
      reads++
      return registryRead(raw())
    }
    expect(await readDoorState({ readSwitch: async () => "absent", readRegistry })).toEqual({ switch: "absent" })
    expect(await readDoorState({ readSwitch: async () => "invalid", readRegistry })).toEqual({ switch: "invalid" })
    expect(reads).toBe(0)
    expect((await readDoorState({ readSwitch: async () => "registry", readRegistry })).switch).toBe("registry")
    expect(reads).toBe(1)
    const fails = async () => {
      throw new Error("no")
    }
    expect(await readDoorState({ readSwitch: fails })).toEqual({ switch: "invalid" })
    expect(await readDoorState({ readSwitch: async () => "registry", readRegistry: fails })).toEqual({ switch: "invalid" })
  })
})

describe("what the door answers", () => {
  it("says nothing when it is not switched on", () => {
    expect(judgeDoor({ switch: "absent" }, ask({ subject: "nobody", closedApps: [APP] }))).toEqual({ ok: true })
  })

  it("allows a recorded owner, naming the person and the binding", () => {
    expect(judgeDoor(on(), ask())).toEqual({ ok: true, audit: { identity: `telegram:${SUBJECT}`, personId: "ada", decision: "allowed", bindingId: "own" } })
  })

  it("asks for page tools separately from entry and honours a deny of just that permission", () => {
    expect(judgeDoor(on(), ask(), true)).toMatchObject({ ok: true, toolAccess: "owner" })
    expect(judgeDoor(on({ bindings: [binding("open", { permissions: ["app.screen.open"] })] }), ask(), true))
      .toMatchObject({ ok: true, toolAccess: "screen" })
    const deny = binding("deny", { permissions: [USE_APP_TOOLS_PERMISSION], effect: "deny" })
    expect(judgeDoor(on({ bindings: [owner, deny] }), ask(), true)).toMatchObject({ ok: true, toolAccess: "screen" })
    expect(judgeDoor({ switch: "absent" }, ask(), true)).toEqual({ ok: true })
  })

  it("gives the tools only to a person who is alive, whatever the grants are written for", () => {
    const everyone = binding("everyone", { who: "public://all", permissions: ["app.screen.open", "app.tools.use"] })
    const suspended = person("ada", { identities: [identity(SUBJECT, { state: "suspended" })] })
    const cases = [
      on({ persons: [suspended], bindings: [owner, everyone] }),
      on({ persons: [person("ada", { state: "disabled" })], bindings: [owner, everyone] }),
      on({ persons: [person("bob")], bindings: [everyone] }),
    ]
    for (const state of cases) expect(judgeDoor(state, ask(), true)).not.toMatchObject({ ok: true, toolAccess: "owner" })
    expect(judgeDoor(on(), ask(), true)).toMatchObject({ ok: true, toolAccess: "owner" })
  })

  it("refuses an identity no record knows, with no message", () => {
    expect(judgeDoor(on(), ask({ subject: "999" }))).toEqual({ ok: false, refusal: "access_refused", audit: { identity: "telegram:999", decision: "no-grant" } })
  })

  it("answers a fixed sentence when the records or the switch cannot be used", () => {
    expect(judgeDoor({ switch: "invalid" }, ask())).toMatchObject({ ok: false, refusal: "access_unavailable", message: SWITCH_INVALID_MESSAGE })
    expect(judgeDoor({ switch: "registry", registry: { state: "missing", message: MISSING_MESSAGE } }, ask())).toMatchObject({
      ok: false, refusal: "access_unavailable", message: MISSING_MESSAGE, audit: { decision: "registry-missing" },
    })
    expect(judgeDoor({ switch: "registry", registry: registryRead({}) }, ask())).toMatchObject({
      ok: false, refusal: "access_unavailable", message: INVALID_MESSAGE, audit: { decision: "registry-invalid" },
    })
  })

  it.each([
    ["closedApps", { closedApps: [APP] }, "derived-closed-app-0"],
    ["access.remote", { remoteDenied: true }, "derived-remote-off"],
    ["isolation", { isolated: true }, "derived-isolated"],
  ] as const)("turns %s into a deny on the app, over the owner's allow", (_name, settings, bindingId) => {
    expect(judgeDoor(on(), ask(settings))).toMatchObject({ ok: false, refusal: "access_refused", audit: { decision: "denied-by-binding", bindingId } })
  })

  it("leaves the other apps open beside a closed one", () => {
    expect(judgeDoor(on(), ask({ closedApps: ["@acme/ledger"] })).ok).toBe(true)
  })

  it("refuses everyone on a derived deny it cannot build, and says so", () => {
    const tooLong = "a".repeat(2100)
    expect(judgeDoor(on(), ask({ closedApps: [tooLong] }))).toMatchObject({
      ok: false, audit: { decision: "derived-deny-malformed:closedApps:everyone-is-refused" },
    })
  })

  it.each(["@acme/Notes", "@acme%20x/notes", "a%20b"])("refuses the id %s, never a changed spelling of it", appId => {
    const state = on({ bindings: [owner, binding("lower", { on: "host/apps/%40acme%2Fnotes" })] })
    expect(judgeDoor(state, ask({ appId }))).toMatchObject({ ok: false, audit: { decision: "app-id-is-not-a-resource" } })
  })
})

describe("the Telegram channel adapter", () => {
  const keys = newTestTelegramKeys()

  it("yields the provider and the account of a proof, and nothing about rights", () => {
    const adapter = telegramChannelAdapter()
    const proof = signProof(proofFields({ authDate: NOW / 1000, userId: 42 }), "7000000001", keys)
    const out = adapter.verify(proof, { botIds: ["7000000001"], nowMs: NOW, publicKey: keys.publicKey })
    expect(out.ok && out.identity).toEqual({ provider: "telegram", subject: "42" })
    expect(out.ok && Object.keys(out).sort()).toEqual(["botId", "expiresAtMs", "identity", "ok", "proofHash"])
    expect(adapter.verify("garbage", { botIds: ["7000000001"], nowMs: NOW }).ok).toBe(false)
    expect(adapter.subjectsCanChangeHands).toBe(true)
  })
})
