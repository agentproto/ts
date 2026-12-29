import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { allowPhoneConnect, phoneConnectStatus, readPhoneConnectSetting, revokePhoneConnect, withPhoneConnectAllowed, withPhoneConnectRevoked } from "../settings.js"

describe("accounts.phoneConnect, read", () => {
  it("is closed by default: absent, switched off, or with nothing to check against", () => {
    expect(readPhoneConnectSetting(undefined)).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({})).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({ phoneConnect: {} })).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({ phoneConnect: { telegramIds: ["1"], telegramBotIds: ["2"] } })).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({ phoneConnect: { enabled: false, telegramIds: ["1"], telegramBotIds: ["2"] } })).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({ phoneConnect: { enabled: true, telegramIds: [], telegramBotIds: ["2"] } })).toEqual({ state: "off" })
    expect(readPhoneConnectSetting({ phoneConnect: { enabled: true, telegramIds: ["1"] } })).toEqual({ state: "off" })
  })

  it("reads an explicit setting, and reads anything wrong as invalid, never wider", () => {
    expect(readPhoneConnectSetting({ phoneConnect: { enabled: true, telegramIds: ["1", "1"], telegramBotIds: ["2"] } })).toEqual({ state: "on", telegramIds: ["1"], telegramBotIds: ["2"] })
    for (const bad of [
      "yes", [], null, { enabled: "true" }, { enabled: true, telegramIds: "1" }, { enabled: true, telegramIds: [1] }, { enabled: true, telegramIds: ["x"] },
      { enabled: true, telegramIds: ["1"], telegramBotIds: ["2"], extra: 1 }, { enabled: true, telegramIds: Array.from({ length: 9 }, (_, i) => String(i + 1)), telegramBotIds: ["2"] },
    ]) expect(readPhoneConnectSetting({ phoneConnect: bad }), JSON.stringify(bad)).toMatchObject({ state: "invalid" })
    expect(readPhoneConnectSetting("nope")).toMatchObject({ state: "invalid" })
  })
})

describe("accounts.phoneConnect, written by the local command and an authorized host only", () => {
  it("allow adds the account and the bot and switches on; revoke withdraws, and with none left switches off and clears the bots", () => {
    const a = withPhoneConnectAllowed({ other: 1 }, { telegramId: "42", botId: "7000000001" })
    expect(a).toMatchObject({ ok: true, config: { other: 1, accounts: { phoneConnect: { enabled: true, telegramIds: ["42"], telegramBotIds: ["7000000001"] } } }, setting: { state: "on", telegramIds: ["42"] } })
    if (!a.ok) return
    const b = withPhoneConnectAllowed(a.config, { telegramId: "43", botId: "7000000002" })
    expect(b).toMatchObject({ ok: true, setting: { state: "on", telegramIds: ["42", "43"], telegramBotIds: ["7000000001", "7000000002"] } })
    if (!b.ok) return
    const c = withPhoneConnectRevoked(b.config, { telegramId: "42" })
    expect(c).toMatchObject({ ok: true, setting: { state: "on", telegramIds: ["43"], telegramBotIds: ["7000000001", "7000000002"] } })
    if (!c.ok) return
    const d = withPhoneConnectRevoked(c.config, { telegramId: "43" })
    expect(d).toMatchObject({ ok: true, setting: { state: "off" }, config: { accounts: { phoneConnect: { enabled: false, telegramIds: [], telegramBotIds: [] } } } })
  })

  it("allow after a withdrawal starts from empty lists: nothing left behind comes back", () => {
    const closed = { accounts: { phoneConnect: { enabled: false, telegramIds: ["1", "2"], telegramBotIds: ["9"] } } }
    expect(withPhoneConnectAllowed(closed, { telegramId: "42", botId: "7" })).toMatchObject({
      ok: true, config: { accounts: { phoneConnect: { enabled: true, telegramIds: ["42"], telegramBotIds: ["7"] } } },
    })
    // Absent `enabled` is closed too.
    expect(withPhoneConnectAllowed({ accounts: { phoneConnect: { telegramIds: ["1"], telegramBotIds: ["9"] } } }, { telegramId: "42", botId: "7" })).toMatchObject({
      config: { accounts: { phoneConnect: { telegramIds: ["42"], telegramBotIds: ["7"] } } },
    })
  })

  it("allow judges the real state: a switch that is on with no bot to check against is closed, so nothing it holds comes back", () => {
    const hollow = { accounts: { phoneConnect: { enabled: true, telegramIds: ["1", "2"], telegramBotIds: [] } } }
    expect(readPhoneConnectSetting(hollow.accounts)).toEqual({ state: "off" })
    expect(withPhoneConnectAllowed(hollow, { telegramId: "42", botId: "7" })).toMatchObject({
      ok: true, config: { accounts: { phoneConnect: { enabled: true, telegramIds: ["42"], telegramBotIds: ["7"] } } },
    })
    const noIds = { accounts: { phoneConnect: { enabled: true, telegramIds: [], telegramBotIds: ["9"] } } }
    expect(withPhoneConnectAllowed(noIds, { telegramId: "42", botId: "7" })).toMatchObject({
      config: { accounts: { phoneConnect: { telegramIds: ["42"], telegramBotIds: ["7"] } } },
    })
  })

  it("refuses an id that is not digits, and a value already wrong; revoking a wrong value closes it", () => {
    expect(withPhoneConnectAllowed({}, { telegramId: "4 2", botId: "1" })).toMatchObject({ ok: false })
    expect(withPhoneConnectAllowed({}, { telegramId: "42", botId: "bot" })).toMatchObject({ ok: false })
    expect(withPhoneConnectAllowed({ accounts: { phoneConnect: "wide" } }, { telegramId: "42", botId: "1" })).toMatchObject({ ok: false })
    const closed = withPhoneConnectRevoked({ accounts: { phoneConnect: "wide" } }, { all: true })
    expect(closed).toMatchObject({ ok: true, setting: { state: "off" } })
    expect(withPhoneConnectRevoked({}, {})).toMatchObject({ ok: false })
  })

  describe("on a configuration file", () => {
    const dirs: string[] = []
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
    const tmp = () => { const d = mkdtempSync(join(tmpdir(), "pc-settings-")); dirs.push(d); return join(d, "config.json") }

    it("allow, status, revoke, kept apart from the rest of the file, owner-only", async () => {
      const path = tmp()
      writeFileSync(path, JSON.stringify({ version: 1, titler: { model: "keep-me" } }))
      expect(await phoneConnectStatus(path)).toEqual({ state: "off" })
      expect(await allowPhoneConnect({ telegramId: "42", botId: "7000000001" }, { path })).toEqual({ ok: true, setting: { state: "on", telegramIds: ["42"], telegramBotIds: ["7000000001"] } })
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(await revokePhoneConnect({ all: true }, { path })).toMatchObject({ ok: true, setting: { state: "off" } })
      const written = JSON.parse(readFileSync(path, "utf8"))
      expect(written.accounts.phoneConnect).toEqual({ enabled: false, telegramIds: [], telegramBotIds: [] })
      expect(written.titler).toEqual({ model: "keep-me" })
    })

    it("a file that exists but cannot be read as a JSON object is refused and left exactly as it was", async () => {
      for (const content of ['{ "daemon": { "port": 1234 ', "[1,2]", "null", '"text"', ""]) {
        const path = tmp()
        writeFileSync(path, content)
        const before = readFileSync(path, "utf8")
        for (const out of [await allowPhoneConnect({ telegramId: "42", botId: "7" }, { path }), await revokePhoneConnect({ all: true }, { path })]) {
          expect(out, content).toMatchObject({ ok: false })
        }
        expect(readFileSync(path, "utf8"), content).toBe(before)
        expect(await phoneConnectStatus(path)).toMatchObject({ state: "invalid" })
      }
      // A file that cannot be read at all (a directory in its place).
      const dir = tmp()
      mkdirSync(dir)
      expect(await allowPhoneConnect({ telegramId: "42", botId: "7" }, { path: dir })).toMatchObject({ ok: false })
    })

    it("an absent file is {}: allow creates it", async () => {
      const path = tmp()
      expect(await allowPhoneConnect({ telegramId: "42", botId: "7" }, { path })).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(path, "utf8")).accounts.phoneConnect.telegramIds).toEqual(["42"])
    })

    it("reads the file back after writing and says so when the withdrawal did not stick", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "42", botId: "7" }, { path })
      const older = readFileSync(path, "utf8")
      // Another writer, which read the file before ours, puts its older copy on top the moment ours is written.
      const out = await revokePhoneConnect({ telegramId: "42" }, { path, afterSave: () => writeFileSync(path, older) })
      expect(out).toMatchObject({ ok: false })
      expect((out as { reason: string }).reason).toMatch(/lost/)
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "on" })
    })

    it("records allow and revoke in the audit, with the account id and nothing else", async () => {
      const path = tmp()
      const lines: string[] = []
      const audit = { record: (e: unknown) => { lines.push(JSON.stringify(e)) } }
      await allowPhoneConnect({ telegramId: "42", botId: "7000000001" }, { path, audit })
      await revokePhoneConnect({ telegramId: "42" }, { path, audit })
      await allowPhoneConnect({ telegramId: "x", botId: "7" }, { path, audit })
      expect(lines).toEqual([
        JSON.stringify({ action: "allow", ok: true, telegramUserId: "42" }),
        JSON.stringify({ action: "revoke", ok: true, telegramUserId: "42" }),
        JSON.stringify({ action: "allow", ok: false, reason: "internal_error" }),
      ])
    })
  })
})
