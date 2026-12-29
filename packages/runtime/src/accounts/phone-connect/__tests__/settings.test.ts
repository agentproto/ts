import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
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
  it("allow adds the account and the bot and switches on; revoke withdraws, and with none left switches off", () => {
    const a = withPhoneConnectAllowed({ other: 1 }, { telegramId: "42", botId: "7000000001" })
    expect(a).toEqual({ ok: true, config: { other: 1, accounts: { phoneConnect: { enabled: true, telegramIds: ["42"], telegramBotIds: ["7000000001"] } } } })
    if (!a.ok) return
    const b = withPhoneConnectAllowed(a.config, { telegramId: "43", botId: "7000000001" })
    expect(readPhoneConnectSetting((b.ok ? b.config : {}).accounts as never)).toEqual({ state: "on", telegramIds: ["42", "43"], telegramBotIds: ["7000000001"] })
    if (!b.ok) return
    const c = withPhoneConnectRevoked(b.config, { telegramId: "42" })
    expect(readPhoneConnectSetting((c.ok ? c.config : {}).accounts as never)).toMatchObject({ state: "on", telegramIds: ["43"] })
    if (!c.ok) return
    const d = withPhoneConnectRevoked(c.config, { telegramId: "43" })
    expect(readPhoneConnectSetting((d.ok ? d.config : {}).accounts as never)).toEqual({ state: "off" })
  })

  it("refuses an id that is not digits, and a value already wrong (the operator fixes it by hand); revoking a wrong value closes it", () => {
    expect(withPhoneConnectAllowed({}, { telegramId: "4 2", botId: "1" })).toMatchObject({ ok: false })
    expect(withPhoneConnectAllowed({}, { telegramId: "42", botId: "bot" })).toMatchObject({ ok: false })
    expect(withPhoneConnectAllowed({ accounts: { phoneConnect: "wide" } }, { telegramId: "42", botId: "1" })).toMatchObject({ ok: false })
    const closed = withPhoneConnectRevoked({ accounts: { phoneConnect: "wide" } }, { all: true })
    expect(closed).toMatchObject({ ok: true })
    expect(readPhoneConnectSetting((closed.ok ? closed.config : {}).accounts as never)).toEqual({ state: "off" })
    expect(withPhoneConnectRevoked({}, {})).toMatchObject({ ok: false })
  })

  describe("on a configuration file", () => {
    const dirs: string[] = []
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
    const tmp = () => { const d = mkdtempSync(join(tmpdir(), "pc-settings-")); dirs.push(d); return join(d, "config.json") }

    it("allow, status, revoke, kept apart from the rest of the file, owner-only", async () => {
      const path = tmp()
      expect(await phoneConnectStatus(path)).toEqual({ state: "off" })
      expect(await allowPhoneConnect({ telegramId: "42", botId: "7000000001" }, path)).toMatchObject({ ok: true })
      expect(await phoneConnectStatus(path)).toEqual({ state: "on", telegramIds: ["42"], telegramBotIds: ["7000000001"] })
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(await revokePhoneConnect({ all: true }, path)).toMatchObject({ ok: true })
      expect(await phoneConnectStatus(path)).toEqual({ state: "off" })
      expect(JSON.parse(readFileSync(path, "utf8")).accounts.phoneConnect).toMatchObject({ enabled: false })
    })
  })
})
