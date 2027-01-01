/**
 * `access.doors.telegram` through the owner opening service, with the real `config.json` and registry of a temporary home: one block per
 * row of the switch, then what takes access away from a code, a key, a session link and a launcher grant that are already issued.
 */

import { RENAMED_APPS } from "@agentproto/apps"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import { binding, identity, person, raw } from "../../../access/__tests__/fixtures.js"
import { INVALID_MESSAGE, MISSING_MESSAGE, accessRegistryPath } from "../../../access/read.js"
import { agentprotoPath } from "../../../agentproto-home.js"
import { readAccessRegistry } from "../../../access/read.js"
import { encodeResource } from "../../../access/resource-path.js"
import { loadConfigStrictWithRaw } from "../../../config/config-strict.js"
import { newTestTelegramKeys, proofFields, signProof } from "../../../__tests__/helpers/telegram-ed25519-fixture.js"
import { SWITCH_INVALID_MESSAGE } from "../access-door.js"
import { createOwnerOpening, defaultOwnerAuditLogger, SESSION_LINK_APP_ID, type OwnerAuditEntry, type OwnerOpeningDeps } from "../service.js"
import { mintButtonValue } from "../button-value.js"

/** Every file system path the code under test touches, to show which ones it never does. */
const touched = vi.hoisted(() => [] as string[])
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>()
  const spy = <F extends (...args: never[]) => unknown>(fn: F): F =>
    ((...args: never[]) => {
      touched.push(String(args[0]))
      return fn(...args)
    }) as F
  const spied = { ...actual, lstat: spy(actual.lstat as never), stat: spy(actual.stat as never), open: spy(actual.open as never), readFile: spy(actual.readFile as never) }
  return { ...spied, default: spied }
})

/** When set, what the door answers in place of its own verdict. */
const judged = vi.hoisted(() => ({ as: undefined as undefined | { verdict: unknown } }))
vi.mock("../access-door.js", async original => {
  const actual = await original<typeof import("../access-door.js")>()
  return { ...actual, judgeDoor: (...args: Parameters<typeof actual.judgeDoor>) => (judged.as ? judged.as.verdict : actual.judgeDoor(...args)) }
})

const BOT = "7000000001"
const OWNER = "42"
const keys = newTestTelegramKeys()
const APP = "@acme/notes"
const OTHER = "@acme/ledger"
const LAUNCHER = "@acme/launcher"
const launcher = { appId: LAUNCHER, origin: "https://launch.example.com", credentialFile: "/nonexistent/credential", allowedApps: [APP] }
const ada = (more: Parameters<typeof person>[1] = {}) => person("ada", { identities: [identity(OWNER)], ...more })
const own = binding("own")
const registry = (more: Record<string, unknown> = {}) => raw({ persons: [ada()], bindings: [own], ...more })

const SWITCH_ON = { doors: { telegram: "registry" } }

async function writeConfig(access: unknown, opening: Record<string, unknown> = {}): Promise<void> {
  await mkdir(agentprotoPath(), { recursive: true })
  await writeFile(
    agentprotoPath("config.json"),
    JSON.stringify({ apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], launcher, ...opening } }, ...(access === undefined ? {} : { access }) }),
  )
}
/** `undefined`: no registry at all. A string: the file's text as it is. */
async function writeRegistry(value: unknown): Promise<void> {
  const path = accessRegistryPath()
  await rm(dirname(path), { recursive: true, force: true })
  if (value === undefined) return
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 })
}

let seq = 0
function rig(apps: string[] = [APP, OTHER, LAUNCHER, SESSION_LINK_APP_ID], more: Partial<OwnerOpeningDeps> = {}) {
  const audit: OwnerAuditEntry[] = []
  const installed = new Map<string, { access?: { remote?: boolean } }>(apps.map(id => [id, {}]))
  const isolated: string[] = []
  const svc = createOwnerOpening({
    registry: { getApp: id => installed.get(id) },
    isolation: () => ({ setting: { state: "ok", ids: isolated } }),
    audit: e => audit.push(e),
    telegramPublicKey: keys.publicKey,
    sessions: { get: () => ({ kind: "agent-cli" }) },
    linkKeyPath: agentprotoPath("link-key"),
    buttonKeyPath: agentprotoPath("button-key"),
    ...more,
  })
  const proof = () => signProof({ ...proofFields({ userId: Number(OWNER) }), query_id: `d${++seq}` }, BOT, keys)
  return { svc, audit, installed, isolated, proof }
}
type Rig = ReturnType<typeof rig>

const sha = (s: string) => createHash("sha256").update(s).digest("hex")

const buttonFor = (app: string): string =>
  mintButtonValue({ app, account: OWNER, bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, agentprotoPath("button-key"))

async function openKey(r: Rig, app = APP): Promise<string> {
  // The session app's key is opened from the host's own button: a session link needs it.
  const ex = await r.svc.exchange(r.proof(), app, undefined, app === SESSION_LINK_APP_ID ? buttonFor(app) : undefined)
  if (!ex.ok) throw new Error(`exchange refused: ${ex.error}`)
  const out = await r.svc.redeem(ex.code, app, undefined)
  if (!out.ok) throw new Error(`redeem refused: ${out.error}`)
  return out.key
}

/** Everything the service can be asked to let in, issued while access is open, and whether each still passes. */
async function issued(r: Rig) {
  const code = await r.svc.exchange(r.proof(), APP, undefined)
  if (!code.ok) throw new Error(code.error)
  const key = await openKey(r)
  const sessionKey = await openKey(r, SESSION_LINK_APP_ID)
  const link = await r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)
  if (!link.ok) throw new Error(link.error)
  const start = await r.svc.startLauncher(r.proof(), launcher, undefined)
  if (!start.ok) throw new Error(start.error)
  return { code: code.code, key, sessionKey, grant: start.grant }
}

async function expectAllRefused(r: Rig, it: Awaited<ReturnType<typeof issued>>, message?: string): Promise<void> {
  const said = message === undefined ? {} : { message }
  expect(await r.svc.redeem(it.code, APP, undefined)).toEqual({ ok: false, error: "access_withdrawn", ...said })
  expect(await r.svc.checkKey(it.key, APP)).toMatchObject({ ok: false, status: 403, error: "owner_access_withdrawn", ...said })
  expect(await r.svc.checkTargetApp(it.key, OTHER)).toMatchObject({ ok: false })
  expect(await r.svc.launch(it.grant, APP, launcher, undefined)).toEqual({ ok: false, error: "launcher_target_denied", ...said })
  expect(await r.svc.startLauncher(r.proof(), launcher, undefined)).toMatchObject({ ok: false, ...said })
  expect(await r.svc.issueSessionLink(it.sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).toEqual({ ok: false, status: 403, error: "owner_access_withdrawn", ...said })
  // The session link already issued: its key is re-read and refused (dropped on a real refusal), with every token bound to it.
  await r.svc.linkRefSettle(sha(it.sessionKey))
  expect(r.svc.linkRefLive(sha(it.sessionKey))).toBe(false)
}

async function expectAllOpen(r: Rig): Promise<void> {
  const it = await issued(r)
  expect((await r.svc.redeem(it.code, APP, undefined)).ok).toBe(true)
  expect((await r.svc.checkKey(it.key, APP)).ok).toBe(true)
  expect((await r.svc.checkTargetApp(it.key, OTHER)).ok).toBe(true)
  expect((await r.svc.launch(it.grant, APP, launcher, undefined)).ok).toBe(true)
  await r.svc.linkRefSettle(sha(it.sessionKey))
  expect(r.svc.linkRefLive(sha(it.sessionKey))).toBe(true)
}

const exchangeOf = (r: Rig, app = APP) => r.svc.exchange(r.proof(), app, undefined)

describe("switch absent", () => {
  it("is today's access, and the registry is never touched", async () => {
    await writeConfig(undefined)
    // Records that would refuse everyone, were they read.
    await writeRegistry("not even JSON")
    const r = rig()
    const access = dirname(accessRegistryPath())
    touched.length = 0
    await expectAllOpen(r)
    expect(touched.filter(p => p.startsWith(access))).toEqual([])
    // No new field on any audit line.
    expect(r.audit.filter(e => e.identity || e.personId || e.decision || e.bindingId)).toEqual([])
    // The watch does see the registry once the door is on: the empty list above means something.
    await writeConfig(SWITCH_ON)
    await exchangeOf(r)
    expect(touched.filter(p => p.startsWith(access))).not.toEqual([])
  })
})

describe('switch "registry", records readable', () => {
  it("opens to an account that is on the list and allowed by its records", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    await expectAllOpen(r)
    expect(r.audit.find(e => e.ok && e.route === "exchange")).toMatchObject({ identity: `telegram:${OWNER}`, personId: "ada", decision: "allowed", bindingId: "own" })
    for (const route of ["exchange", "key", "session_link", "launcher_exchange", "launch"]) {
      expect(r.audit.find(e => e.ok && e.route === route)?.decision, route).toBe("allowed")
    }
  })

  it("still wants the account on the list: the records add a condition, they replace none", async () => {
    await writeConfig(SWITCH_ON, { telegramIds: ["43"] })
    await writeRegistry(registry())
    expect(await exchangeOf(rig())).toEqual({ ok: false, error: "no_access" })
  })

  it.each([
    ["the account is in no record", { persons: [person("bob")] }],
    ["the person is disabled", { persons: [ada({ state: "disabled" })] }],
    ["the identity is suspended", { persons: [ada({ identities: [identity(OWNER, { state: "suspended" })] })] }],
    ["the identity is pending", { persons: [ada({ identities: [identity(OWNER, { state: "pending" })] })] }],
    ["the person holds nothing", { bindings: [] }],
    ["a deny was added", { bindings: [own, binding("stop", { effect: "deny" })] }],
  ])("refuses everything issued before, without a restart, once %s", async (_name, change) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeRegistry(registry(change))
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
    await expectAllRefused(r, before)
    expect(r.audit.find(e => !e.ok && e.route === "revalidate")).toMatchObject({ reason: "access_refused", identity: `telegram:${OWNER}` })
  })

  it("refuses everything issued before once the account leaves the list", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeConfig(SWITCH_ON, { telegramIds: ["43"] })
    await expectAllRefused(r, before)
  })

  it("closes a listed app to the engine as well as to the opening, and says both on the audit line", async () => {
    await writeConfig(SWITCH_ON, { closedApps: [APP] })
    await writeRegistry(registry())
    const r = rig()
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
    expect(r.audit.at(-1)).toMatchObject({ reason: "app_closed", decision: "denied-by-binding", bindingId: "derived-closed-app-0" })
    r.installed.set(OTHER, { access: { remote: false } })
    await exchangeOf(r, OTHER)
    expect(r.audit.at(-1)).toMatchObject({ reason: "remote_denied", decision: "denied-by-binding", bindingId: "derived-remote-off" })
    r.isolated.push(LAUNCHER)
    await exchangeOf(r, LAUNCHER)
    expect(r.audit.at(-1)).toMatchObject({ reason: "app_isolated", decision: "denied-by-binding", bindingId: "derived-isolated" })
  })

  it("refuses every app when a setting cannot be turned into a deny, and the audit line says so", async () => {
    await writeConfig(SWITCH_ON, { closedApps: ["a".repeat(2100)] })
    await writeRegistry(registry())
    const r = rig()
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
    expect(r.audit.at(-1)).toMatchObject({ decision: "derived-deny-malformed:closedApps:everyone-is-refused" })
  })

  it("decides on the installed app, not on the id the address names", async () => {
    const [before, after] = Object.entries(RENAMED_APPS)[0]!
    const path = (app: string) => `host/apps/${encodeURIComponent(app)}`
    const allow = (app: string) => binding("one", { permissions: ["app.screen.open"], on: path(app) })
    await writeConfig(SWITCH_ON)
    // Installed under the old id only; the address names the new one.
    const r = rig([before])
    await writeRegistry(registry({ bindings: [allow(after)] }))
    expect(await exchangeOf(r, after)).toEqual({ ok: false, error: "no_access" })
    await writeRegistry(registry({ bindings: [allow(before)] }))
    expect(await exchangeOf(r, after)).toMatchObject({ ok: true, appId: before })
  })

  it("writes the identity, the person, the decision and the binding on the line, and no name", async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, "error").mockImplementation(line => void lines.push(String(line)))
    defaultOwnerAuditLogger({ ok: true, route: "exchange", appId: APP, telegramUserId: OWNER, identity: `telegram:${OWNER}`, personId: "ada", decision: "allowed", bindingId: "own" })
    defaultOwnerAuditLogger({ ok: true, route: "exchange", appId: APP, telegramUserId: OWNER })
    spy.mockRestore()
    expect(lines[0]).toContain(` identity=telegram:${OWNER} person=ada decision=allowed binding=own`)
    expect(lines[1]).toBe(`owner-opening: ok route=exchange appId=${APP} telegramUserId=${OWNER} ip=(unknown) door=off`)
  })
})

describe('switch "registry", records missing or not valid', () => {
  it.each([
    ["missing", undefined, MISSING_MESSAGE],
    ["not JSON", "{", INVALID_MESSAGE],
    ["half-written", { version: 1 }, INVALID_MESSAGE],
    ["holding an unknown field", registry({ extra: true }), INVALID_MESSAGE],
  ])("refuses every entry when the registry is %s, with the fixed sentence and no fallback", async (_name, value, message) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeRegistry(value)
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "access_unavailable", message })
    await expectAllRefused(r, before, message)
  })
})

describe("a session link's key after a read that cannot be used", () => {
  const settled = () => new Promise(resolve => setTimeout(resolve, 100))

  it.each([
    ["the registry is missing", () => writeRegistry(undefined)],
    ["the switch is invalid", () => writeConfig({ doors: { telegram: "on" } })],
    ["config.json cannot be read", () => writeFile(agentprotoPath("config.json"), '{"access":')],
  ])("is refused and kept while %s, and allowed again by a complete fresh read", async (_name, spoil) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const ref = sha((await issued(r)).sessionKey)
    await spoil()
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(false)
    await settled()
    expect(r.svc.linkRefLive(ref)).toBe(false)
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    await settled()
    // The call that finds it refused asks for the next read.
    r.svc.linkRefLive(ref)
    await vi.waitFor(() => expect(r.svc.linkRefLive(ref)).toBe(true), { timeout: 5_000 })
  })

  it("is refused at once when a key check is the one that could not read", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const it = await issued(r)
    await writeRegistry(undefined)
    expect((await r.svc.checkKey(it.sessionKey, SESSION_LINK_APP_ID)).ok).toBe(false)
    expect(r.svc.linkRefLive(sha(it.sessionKey))).toBe(false)
  })

  it("is dropped on a real refusal, even while the registry cannot be read", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const ref = sha((await issued(r)).sessionKey)
    await writeConfig(SWITCH_ON, { telegramIds: ["43"] })
    await writeRegistry(undefined)
    await r.svc.linkRefSettle(ref)
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(false)
  })
})

describe("a key with no verdict yet", () => {
  it("does not read as live while its first re-read runs", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const ref = sha(await openKey(r, SESSION_LINK_APP_ID))
    expect(r.svc.linkRefLive(ref)).toBe(false)
    expect(r.svc.linkRefLive(ref)).toBe(false)
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(true)
  })
})

describe("a key whose button was withdrawn", () => {
  it.each([
    ["absent", undefined],
    ['"registry"', SWITCH_ON],
  ])("is dropped with its own audit line, switch %s", async (_name, access) => {
    await writeConfig(access)
    await writeRegistry(registry())
    const r = rig()
    const ref = sha((await issued(r)).sessionKey)
    await writeConfig(access, { buttonEpoch: 1 })
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(false)
    expect(r.audit.at(-1)).toMatchObject({ ok: false, route: "revalidate", reason: "button_withdrawn" })
  })
})

describe("a re-read that gives no plain yes closes the key", () => {
  it("withholds the key on an invalid policy and drops it on a valid refusal", async () => {
    await writeConfig(undefined)
    const r = rig()
    const { sessionKey } = await issued(r)
    const ref = sha(sessionKey)
    const path = agentprotoPath("config.json")
    const original = JSON.parse(await readFile(path, "utf8"))
    const setPolicy = (linkPolicy: unknown) => writeFile(path, JSON.stringify({
      ...original, apps: { ...original.apps, linkPolicy },
    }))
    await setPolicy(null)
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(false)
    expect(await r.svc.checkKey(sessionKey, SESSION_LINK_APP_ID)).toMatchObject({ error: "owner_access_withdrawn" })
    await setPolicy({ enabled: false })
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(true)
    await setPolicy({ enabled: true })
    await r.svc.linkRefSettle(ref)
    await setPolicy({ enabled: false })
    expect(await r.svc.checkKey(sessionKey, SESSION_LINK_APP_ID)).toMatchObject({ error: "owner_key_expired" })
  })

  it.each([
    ["no verdict", undefined],
    ["an unknown shape", { ok: "yes" }],
    ["an empty answer", {}],
  ])("%s", async (_name, verdict) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const ref = sha((await issued(r)).sessionKey)
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(true)
    judged.as = { verdict }
    try {
      await r.svc.linkRefSettle(ref)
      expect(r.svc.linkRefLive(ref)).toBe(false)
    } finally {
      judged.as = undefined
    }
  })
})

describe("a check that started earlier never reopens what a later one closed", () => {
  /** A registry reader whose next read can be held: it has read the records as they were, and answers once released. */
  function slowRegistry() {
    let held: { entered: () => void; gate: Promise<void> } | undefined
    const readRegistry = async () => {
      const mine = held
      held = undefined
      const out = await readAccessRegistry()
      if (mine) {
        mine.entered()
        await mine.gate
      }
      return out
    }
    /** Holds the read of `act`, and returns once it has read. */
    const hold = async <T>(act: () => Promise<T>) => {
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const read = new Promise<void>(resolve => { entered = resolve })
      held = { entered, gate }
      const done = act()
      await read
      return async () => {
        release()
        return done
      }
    }
    return { readRegistry, hold }
  }

  async function setUp() {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const slow = slowRegistry()
    const r = rig(undefined, { readRegistry: slow.readRegistry })
    const { sessionKey } = await issued(r)
    return { r, slow, sessionKey, ref: sha(sessionKey) }
  }

  it("a slow re-read ending after a failed re-read", async () => {
    const { r, slow, ref } = await setUp()
    const finish = await slow.hold(() => r.svc.linkRefSettle(ref))
    await writeRegistry(undefined)
    await r.svc.linkRefSettle(ref)
    await finish()
    expect(r.svc.linkRefLive(ref)).toBe(false)
  })

  it("a slow re-read ending after a failed key check", async () => {
    const { r, slow, sessionKey, ref } = await setUp()
    const finish = await slow.hold(() => r.svc.linkRefSettle(ref))
    await writeRegistry(undefined)
    expect((await r.svc.checkKey(sessionKey, SESSION_LINK_APP_ID)).ok).toBe(false)
    await finish()
    expect(r.svc.linkRefLive(ref)).toBe(false)
  })

  it("a slow session link ending after a failed re-read", async () => {
    const { r, slow, sessionKey, ref } = await setUp()
    const finish = await slow.hold(() => r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined))
    await writeRegistry(undefined)
    await r.svc.linkRefSettle(ref)
    await finish()
    expect(r.svc.linkRefLive(ref)).toBe(false)
  })
})

describe("records or switch unusable: nothing is said about the app", () => {
  it.each([
    ["the registry is missing", SWITCH_ON, undefined],
    ["the switch is invalid", { doors: { telegram: "on" } }, registry()],
  ])("answers the same for an installed, a closed and an unknown app when %s", async (_name, access, records) => {
    await writeConfig(access, { closedApps: [OTHER] })
    await writeRegistry(records)
    const r = rig()
    for (const app of [APP, OTHER, "@acme/absent"]) expect(await exchangeOf(r, app)).toMatchObject({ ok: false, error: "access_unavailable" })
    expect(r.audit.map(e => e.reason)).toEqual(["access_unavailable", "access_unavailable", "access_unavailable"])
  })
})

describe("the host's button and the registry", () => {
  const mint = (r: Rig) => r.svc.mintButton({ appId: APP, accountId: OWNER, botId: BOT, ttlSeconds: 60 }, undefined)

  it("a valid button does not open what the records refuse, and the records do not excuse a bad button", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry({ bindings: [] }))
    const r = rig()
    expect(await r.svc.exchange(r.proof(), APP, undefined, buttonFor(APP))).toEqual({ ok: false, error: "no_access" })
    await writeRegistry(registry())
    expect(await r.svc.exchange(r.proof(), APP, undefined, buttonFor(OTHER))).toEqual({ ok: false, error: "button_invalid" })
    expect((await r.svc.exchange(r.proof(), APP, undefined, buttonFor(APP))).ok).toBe(true)
  })

  it("makes no button for an account the registry refuses, nor while it cannot be read", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry({ bindings: [] }))
    const r = rig()
    expect(await mint(r)).toEqual({ ok: false, status: 403, error: "access_refused" })
    await writeRegistry(undefined)
    expect(await mint(r)).toEqual({ ok: false, status: 503, error: "access_unavailable" })
    await writeRegistry(registry())
    expect((await mint(r)).ok).toBe(true)
  })
})

describe("switch holding any other value, or a configuration that cannot be read", () => {
  it.each([
    ["another word", { doors: { telegram: "on" } }],
    ["false", { doors: { telegram: false } }],
    ["a misspelt door", { doors: { telegran: "registry" } }],
  ])("refuses every entry: %s", async (_name, access) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeConfig(access)
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "access_unavailable", message: SWITCH_INVALID_MESSAGE })
    await expectAllRefused(r, before, SWITCH_INVALID_MESSAGE)
  })

  it("refuses every entry when config.json cannot be read", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeFile(join(agentprotoPath(), "config.json"), '{"access":')
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
    await expectAllRefused(r, before)
  })
})

describe("one read of config.json per check", () => {
  /** The file as a service reads it, with `after` run once that read is done: whatever a second read would see. */
  function readingThen(after: () => Promise<void>) {
    const seam = { armed: false, reads: 0 }
    const read: typeof loadConfigStrictWithRaw = async () => {
      const out = await loadConfigStrictWithRaw()
      seam.reads += 1
      if (seam.armed) await after()
      return out
    }
    return { seam, read }
  }

  it.each([
    ["removed", () => rm(agentprotoPath("config.json"))],
    ["replaced by one with no switch and no account", () => writeConfig(undefined, { telegramIds: ["1"] })],
  ])("judges the list and the switch of the same version when the file is %s under it", async (_name, mutate) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const { seam, read } = readingThen(mutate)
    const r = rig(undefined, { readConfigFile: read })
    const before = await issued(r)
    // Listed, switched on, and refused by the records.
    await writeRegistry(registry({ bindings: [] }))
    const acts: Array<() => Promise<{ ok: boolean }>> = [
      () => r.svc.checkKey(before.key, APP),
      () => r.svc.redeem(before.code, APP, undefined),
      () => r.svc.launch(before.grant, APP, launcher, undefined),
      () => r.svc.startLauncher(r.proof(), launcher, undefined),
      () => exchangeOf(r),
    ]
    for (const act of acts) {
      await writeConfig(SWITCH_ON)
      seam.armed = true
      seam.reads = 0
      expect((await act()).ok).toBe(false)
      expect(seam.reads).toBe(1)
      seam.armed = false
    }
  })

  it.each([
    ["a second `access`", '"access":{"doors":{"telegram":"registry"}},"access":{}'],
    ["a second `doors`", '"access":{"doors":{"telegram":"registry"},"doors":{}}'],
    ["a second `telegram`", '"access":{"doors":{"telegram":"registry","telegram":"registry"}}'],
  ])("refuses %s", async (_name, access) => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const before = await issued(r)
    await writeFile(agentprotoPath("config.json"), `{"apps":{"ownerOpening":{"enabled":true,"telegramIds":["${OWNER}"],"telegramBotIds":["${BOT}"],"launcher":${JSON.stringify(launcher)}}},${access}}`)
    expect(await exchangeOf(r)).toMatchObject({ ok: false, error: "access_unavailable" })
    await expectAllRefused(r, before, SWITCH_INVALID_MESSAGE)
  })
})

describe('switch "registry": what an unwelcome caller can make the host do or say', () => {
  it("gives a refused account one answer for an installed, a closed and an unknown app", async () => {
    await writeConfig(SWITCH_ON, { closedApps: [OTHER] })
    await writeRegistry(registry({ bindings: [] }))
    const r = rig()
    for (const app of [APP, OTHER, "@acme/absent"]) expect(await exchangeOf(r, app)).toEqual({ ok: false, error: "no_access" })
    expect(r.audit.map(e => e.reason)).toEqual(["access_refused", "app_closed", "app_unknown"])
  })

  it("reads the registry only for an authentic proof, and binds it to one app even when two ask at once", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    let reads = 0
    const r = rig(undefined, { readRegistry: () => { reads += 1; return readAccessRegistry() } })
    expect(await r.svc.exchange("not a proof", APP, undefined)).toEqual({ ok: false, error: "proof_invalid" })
    expect(await r.svc.startLauncher("not a proof", launcher, undefined)).toEqual({ ok: false, error: "proof_invalid" })
    expect(reads).toBe(0)
    const proof = r.proof()
    const both = await Promise.all([r.svc.exchange(proof, APP, undefined), r.svc.exchange(proof, OTHER, undefined)])
    expect(both.map(o => o.ok).sort()).toEqual([false, true])
    expect(both.find(o => !o.ok)).toEqual({ ok: false, error: "proof_bound" })
  })

  it("closes when a read takes too long, the registry's or the configuration's, and refuses what a session link stands on", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const hung = { registry: false, config: false }
    const never = new Promise<never>(() => {})
    const r = rig(undefined, {
      readTimeoutMs: 200,
      readRegistry: () => (hung.registry ? never : readAccessRegistry()),
      readConfigFile: () => (hung.config ? never : loadConfigStrictWithRaw()),
    })
    const before = await issued(r)
    hung.registry = true
    expect(await exchangeOf(r)).toMatchObject({ ok: false, error: "access_unavailable" })
    expect((await r.svc.checkKey(before.key, APP)).ok).toBe(false)
    await r.svc.linkRefSettle(sha(before.sessionKey))
    expect(r.svc.linkRefLive(sha(before.sessionKey))).toBe(false)
    hung.registry = false
    hung.config = true
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
  })

  it("prints only plain ids and fixed words from the records", () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, "error").mockImplementation(line => void lines.push(String(line)))
    defaultOwnerAuditLogger({ ok: false, route: "call", identity: "telegram:1\nowner-opening: ok", personId: "a b", decision: "x".repeat(200), bindingId: "own", door: "registry" })
    spy.mockRestore()
    expect(lines[0]).toContain(" identity=(unprintable) person=(unprintable) decision=(unprintable) binding=own door=registry")
    expect(lines[0]).not.toContain("\n")
  })

  it("closes what a launcher opened when the launcher's own app is no longer allowed, the target still being", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const start = await r.svc.startLauncher(r.proof(), launcher, undefined)
    if (!start.ok) throw new Error(start.error)
    const launched = await r.svc.launch(start.grant, APP, launcher, undefined)
    if (!launched.ok) throw new Error(launched.error)
    const key = await r.svc.redeem(launched.code, APP, undefined)
    if (!key.ok) throw new Error(key.error)
    expect(await r.svc.checkTargetApp(key.key, OTHER, true)).toEqual({ ok: false })
    expect(await r.svc.checkTargetApp(key.key, APP, true)).toMatchObject({ ok: true, toolAccess: "owner" })
    await writeConfig(SWITCH_ON, { closedApps: [LAUNCHER] })
    expect((await r.svc.checkKey(key.key, APP)).ok).toBe(false)
    expect((await r.svc.launch(start.grant, APP, launcher, undefined)).ok).toBe(false)
  })

  it("refuses a proof that names no bot, even against a list holding a blank entry", async () => {
    const r = rig(undefined, {
      readSetting: async () => ({ state: "on", telegramIds: [OWNER], telegramBotIds: [""], closedApps: [] }),
      verifyProof: (() => ({ ok: true, userId: OWNER, botId: "", proofHash: "h", expiresAtMs: Date.now() + 60_000 })) as never,
    })
    await writeConfig(undefined)
    expect(await exchangeOf(r)).toEqual({ ok: false, error: "no_access" })
    expect(r.audit.at(-1)).toMatchObject({ reason: "bot_not_listed" })
  })
})

describe("managing an app the page is not opened to", () => {
  const withPolicy = (overrides: Record<string, unknown> = {}) => writeFile(agentprotoPath("config.json"), JSON.stringify({
    apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], launcher }, linkPolicy: { enabled: true, overrides } },
    access: SWITCH_ON,
  }))
  const grantOn = (id: string, app: string) => binding(id, { permissions: ["app.screen.open", "app.tools.use"], on: encodeResource({ kind: "app", app }) })
  /** The launcher's own app and the store, and nothing else. */
  const storeOnly = [grantOn("launcher", LAUNCHER), grantOn("store", APP)]
  async function launched(r: Rig): Promise<string> {
    const start = await r.svc.startLauncher(r.proof(), launcher, undefined)
    if (!start.ok) throw new Error(start.error)
    const out = await r.svc.launch(start.grant, APP, launcher, undefined)
    if (!out.ok) throw new Error(out.error)
    const key = await r.svc.redeem(out.code, APP, undefined)
    if (!key.ok) throw new Error(key.error)
    return key.key
  }

  it("is not held to the launcher's list, and a call to that app still is", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const key = await launched(r)
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: true, toolAccess: "owner" })
    expect(await r.svc.checkTargetApp(key, OTHER, true)).toEqual({ ok: false })
  })

  it("still asks the records: a grant on the store only is refused on the other app", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry({ bindings: storeOnly }))
    const r = rig()
    const key = await launched(r)
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: false })
  })

  it("is not held to the link policy, while the page's own app is, and a call to that app still is", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    r.installed.set(APP, { ui: { linkRoute: "telegram-allowed" } } as never)
    const key = await openKey(r)
    await withPolicy()
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: true, toolAccess: "owner" })
    expect(await r.svc.checkTargetApp(key, OTHER, true)).toMatchObject({ ok: false })
    // The store itself is refused by the policy: nothing is run from it.
    await withPolicy({ [APP]: "end-to-end-only" })
    expect(await r.svc.checkKey(key, APP, true)).toMatchObject({ ok: false })
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: false })
  })

  it("keeps every check on the page's own app when it was opened from the launcher", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    r.installed.set(LAUNCHER, { ui: { linkRoute: "telegram-allowed" } } as never)
    const key = await launched(r)
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: true })
    await withPolicy({ [LAUNCHER]: "end-to-end-only" })
    expect(await r.svc.checkTargetApp(key, OTHER, "manage")).toMatchObject({ ok: false })
  })
})

describe("the page tools and what stands on them", () => {
  const screenOnly = () => registry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })

  it("gives no session link to an account that may only open the screen, and its key stays good for the page", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(screenOnly())
    const r = rig()
    const sessionKey = await openKey(r, SESSION_LINK_APP_ID)
    expect(await r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).toEqual({ ok: false, status: 403, error: "tool_access_required" })
    expect(await r.svc.checkKey(sessionKey, SESSION_LINK_APP_ID, true)).toMatchObject({ ok: true, toolAccess: "screen" })
    // The same account with the tools gets one.
    await writeRegistry(registry())
    expect((await r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).ok).toBe(true)
  })

  it("ends a session link when the tools are withdrawn, keeps the key, and brings the link back when they are given again", async () => {
    await writeConfig(SWITCH_ON)
    await writeRegistry(registry())
    const r = rig()
    const sessionKey = await openKey(r, SESSION_LINK_APP_ID)
    expect((await r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).ok).toBe(true)
    const ref = sha(sessionKey)
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(true)
    await writeRegistry(screenOnly())
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(false)
    expect(await r.svc.checkKey(sessionKey, SESSION_LINK_APP_ID, true)).toMatchObject({ ok: true, toolAccess: "screen" })
    await writeRegistry(registry())
    await r.svc.linkRefSettle(ref)
    expect(r.svc.linkRefLive(ref)).toBe(true)
  })

  it("keeps a session link as today with the door off", async () => {
    await writeConfig(undefined)
    const r = rig()
    const sessionKey = await openKey(r, SESSION_LINK_APP_ID)
    expect((await r.svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).ok).toBe(true)
    await r.svc.linkRefSettle(sha(sessionKey))
    expect(r.svc.linkRefLive(sha(sessionKey))).toBe(true)
  })
})
