/**
 * A host with two bots (`apps.ownerOpening.telegramBotIds`): a listed account enters through either, and removing one closes what was opened
 * through it, and only that. Real `config.json` and registry of a temporary home, with the access door off and on.
 */

import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { describe, expect, it } from "vitest"

import { binding, identity, person, raw } from "../../../access/__tests__/fixtures.js"
import { accessRegistryPath } from "../../../access/read.js"
import { agentprotoPath } from "../../../agentproto-home.js"
import { newTestTelegramKeys, proofFields, signProof } from "../../../__tests__/helpers/telegram-ed25519-fixture.js"
import { mintButtonValue } from "../button-value.js"
import { createOwnerOpening, SESSION_LINK_APP_ID, type OwnerOpening } from "../service.js"

const FIRST = "7000000001"
const SECOND = "7000000002"
const UNLISTED = "7000000003"
const OWNER = "42"
const keys = newTestTelegramKeys()
const APP = "@acme/notes"
const launcher = { appId: "@acme/launcher", origin: "https://launch.example.com", credentialFile: "/nonexistent/credential", allowedApps: [APP] }
const sha = (s: string) => createHash("sha256").update(s).digest("hex")

let seq = 0
const proof = (bot: string, userId = Number(OWNER)) => signProof({ ...proofFields({ userId }), query_id: `b${++seq}` }, bot, keys)

async function writeConfig(bots: string[], access: unknown): Promise<void> {
  await mkdir(agentprotoPath(), { recursive: true })
  const ownerOpening = { enabled: true, telegramIds: [OWNER], telegramBotIds: bots, launcher }
  await writeFile(agentprotoPath("config.json"), JSON.stringify({ apps: { ownerOpening }, ...(access === undefined ? {} : { access }) }))
}

function service(): OwnerOpening {
  const installed = new Map<string, { access?: { remote?: boolean } }>([APP, SESSION_LINK_APP_ID, launcher.appId].map(id => [id, {}]))
  return createOwnerOpening({
    registry: { getApp: id => installed.get(id) },
    audit: () => {},
    telegramPublicKey: keys.publicKey,
    sessions: { get: () => ({ kind: "agent-cli" }) },
    linkKeyPath: agentprotoPath("link-key"),
    buttonKeyPath: agentprotoPath("button-key"),
  })
}

async function code(svc: OwnerOpening, bot: string, app = APP): Promise<string> {
  // A session link needs a key opened from the host's own button.
  const button = app === SESSION_LINK_APP_ID ? mintButtonValue({ app, account: OWNER, bot, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, agentprotoPath("button-key")) : undefined
  const out = await svc.exchange(proof(bot), app, undefined, button)
  if (!out.ok) throw new Error(out.error)
  return out.code
}
async function key(svc: OwnerOpening, ownerCode: string, app = APP): Promise<string> {
  const out = await svc.redeem(ownerCode, app, undefined)
  if (!out.ok) throw new Error(out.error)
  return out.key
}

/** Everything one bot can open: a key, a code not yet swapped, a session link, and a launcher's grant, code and key. */
async function openedThrough(svc: OwnerOpening, bot: string) {
  const sessionKey = await key(svc, await code(svc, bot, SESSION_LINK_APP_ID), SESSION_LINK_APP_ID)
  expect((await svc.issueSessionLink(sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).ok).toBe(true)
  const start = await svc.startLauncher(proof(bot), launcher, undefined)
  if (!start.ok) throw new Error(start.error)
  const launch = async () => {
    const out = await svc.launch(start.grant, APP, launcher, undefined)
    if (!out.ok) throw new Error(out.error)
    return out.code
  }
  return {
    key: await key(svc, await code(svc, bot)),
    code: await code(svc, bot),
    sessionKey,
    grant: start.grant,
    launcherCode: await launch(),
    launcherKey: await key(svc, await launch()),
  }
}

describe.each([
  ["switch absent", undefined],
  ['switch "registry"', { doors: { telegram: "registry" } }],
])("two bots, %s", (_name, access) => {
  async function setUp() {
    const path = accessRegistryPath()
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify(raw({ persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")] })), { mode: 0o600 })
    await writeConfig([FIRST, SECOND], access)
    return service()
  }

  it("closes what was opened through a removed bot at the next check, and nothing of the other", async () => {
    const svc = await setUp()
    const gone = await openedThrough(svc, FIRST)
    const kept = await openedThrough(svc, SECOND)
    await writeConfig([SECOND], access)

    for (const held of [gone.key, gone.launcherKey]) {
      expect(await svc.checkKey(held, APP)).toMatchObject({ ok: false, error: "owner_access_withdrawn" })
      expect(await svc.checkTargetApp(held, APP)).toMatchObject({ ok: false })
    }
    for (const held of [gone.code, gone.launcherCode]) expect(await svc.redeem(held, APP, undefined)).toEqual({ ok: false, error: "access_withdrawn" })
    expect(await svc.launch(gone.grant, APP, launcher, undefined)).toMatchObject({ ok: false })
    expect(await svc.issueSessionLink(gone.sessionKey, SESSION_LINK_APP_ID, "sess_1", undefined)).toMatchObject({ ok: false, error: "owner_access_withdrawn" })
    await svc.linkRefSettle(sha(gone.sessionKey))
    expect(svc.linkRefLive(sha(gone.sessionKey))).toBe(false)

    for (const held of [kept.key, kept.launcherKey]) {
      expect((await svc.checkKey(held, APP)).ok).toBe(true)
      expect((await svc.checkTargetApp(held, APP)).ok).toBe(true)
    }
    for (const held of [kept.code, kept.launcherCode]) expect((await svc.redeem(held, APP, undefined)).ok).toBe(true)
    expect((await svc.launch(kept.grant, APP, launcher, undefined)).ok).toBe(true)
    await svc.linkRefSettle(sha(kept.sessionKey))
    expect(svc.linkRefLive(sha(kept.sessionKey))).toBe(true)
  })

  it("refuses an account that is not an owner through both bots, and a proof of a bot that is not listed", async () => {
    const svc = await setUp()
    for (const bot of [FIRST, SECOND]) {
      expect(await svc.exchange(proof(bot, 77), APP, undefined)).toEqual({ ok: false, error: "no_access" })
      expect(await svc.startLauncher(proof(bot, 77), launcher, undefined)).toMatchObject({ ok: false })
    }
    expect(await svc.exchange(proof(UNLISTED), APP, undefined)).toEqual({ ok: false, error: "proof_invalid" })
    expect(await svc.startLauncher(proof(UNLISTED), launcher, undefined)).toEqual({ ok: false, error: "proof_invalid" })
  })
})
