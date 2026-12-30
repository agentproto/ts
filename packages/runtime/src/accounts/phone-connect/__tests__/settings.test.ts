import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { configSet } from "../../../config/config-tools.js"
import { createRuntimeEvents } from "../../../events.js"
import { allowPhoneConnect, phoneConnectStatus, readPhoneConnectFromConfig, readPhoneConnectSetting, revokePhoneConnect, withPhoneConnectAllowed, withPhoneConnectRevoked } from "../settings.js"
import { createPhoneConnectAccess } from "../access.js"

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

describe("accounts.phoneConnect, read from the host's own file", () => {
  const saved = process.env.AGENTPROTO_HOME
  let home = ""
  afterEach(() => {
    if (saved === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = saved
    rmSync(home, { recursive: true, force: true })
  })
  const OPEN = '"accounts":{"phoneConnect":{"enabled":true,"telegramIds":["42"],"telegramBotIds":["7000000001"]}}'
  const read = (content?: string) => {
    home = mkdtempSync(join(tmpdir(), "pc-read-"))
    process.env.AGENTPROTO_HOME = home
    if (content !== undefined) writeFileSync(join(home, "config.json"), content)
    return readPhoneConnectFromConfig()
  }

  it("is closed, door included, on a file the revoke command refuses to edit", async () => {
    const setting = await read(`{"access":{},"access":{},${OPEN}}`)
    expect(setting.state).toBe("invalid")
    expect((await revokePhoneConnect({ all: true })).ok).toBe(false)
    const door = createPhoneConnectAccess({ audit: { record: () => {} } })
    door.openOpening("opening-1")
    expect(await door.exchange({ openingId: "opening-1", pageInstance: "page-instance-0001-abcdef", proof: "x" })).toEqual({ ok: false, reason: "switch_off" })
  })

  it("reads a key written twice with no access section as before: the last one wins", async () => {
    expect(await read(`{"titler":{},"titler":{},${OPEN}}`)).toMatchObject({ state: "on" })
  })

  it("reads a missing file as off", async () => {
    expect(await read()).toEqual({ state: "off" })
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

  it("a revoke never opens anything: revoking one account of a CLOSED setting leaves it closed", () => {
    for (const closed of [
      { enabled: false, telegramIds: ["1", "2"], telegramBotIds: ["9"] },
      { telegramIds: ["1", "2"], telegramBotIds: ["9"] },
      { enabled: true, telegramIds: ["1", "2"], telegramBotIds: [] }, // switched on, but nothing to check against: closed
    ]) {
      const out = withPhoneConnectRevoked({ accounts: { phoneConnect: closed } }, { telegramId: "1" })
      expect(out, JSON.stringify(closed)).toMatchObject({ ok: true, setting: { state: "off" } })
      expect(readPhoneConnectSetting((out.ok ? out.config : {}).accounts as never)).toEqual({ state: "off" })
      expect(JSON.stringify(out)).not.toContain('"enabled":true')
    }
    // An open setting stays open for the others; the last account leaving closes it.
    expect(withPhoneConnectRevoked({ accounts: { phoneConnect: { enabled: true, telegramIds: ["1", "2"], telegramBotIds: ["9"] } } }, { telegramId: "1" })).toMatchObject({ setting: { state: "on", telegramIds: ["2"] } })
  })

  it("no writer but `allow` ever writes enabled:true", () => {
    const states = [{}, { enabled: false, telegramIds: ["1"], telegramBotIds: ["9"] }, { enabled: true, telegramIds: ["1"], telegramBotIds: [] }, { enabled: true, telegramIds: ["1"], telegramBotIds: ["9"] }, "wide"]
    for (const phoneConnect of states) {
      for (const input of [{ telegramId: "1" }, { telegramId: "2" }, { all: true }]) {
        const out = withPhoneConnectRevoked({ accounts: { phoneConnect } }, input)
        const before = readPhoneConnectSetting({ phoneConnect })
        const after = out.ok ? out.setting : before
        // From a closed state a revoke can only end closed.
        if (before.state !== "on") expect(after.state, JSON.stringify({ phoneConnect, input })).not.toBe("on")
      }
    }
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

    it("two writers at once lose nothing: every revoke and every allow lands", async () => {
      const path = tmp()
      for (const id of ["1", "2", "3", "4"]) await allowPhoneConnect({ telegramId: id, botId: "7" }, { path })
      const outs = await Promise.all([
        revokePhoneConnect({ telegramId: "1" }, { path }),
        revokePhoneConnect({ telegramId: "2" }, { path }),
        allowPhoneConnect({ telegramId: "5", botId: "7" }, { path }),
        allowPhoneConnect({ telegramId: "6", botId: "7" }, { path }),
        revokePhoneConnect({ telegramId: "3" }, { path }),
      ])
      // Revokes always land; an allow overtaken by another writer says so (it is never retried), and what it says is true.
      expect([outs[0]!.ok, outs[1]!.ok, outs[4]!.ok]).toEqual([true, true, true])
      const final = await phoneConnectStatus(path)
      expect(final).toMatchObject({ state: "on" })
      const ids = [...(final as unknown as { telegramIds: string[] }).telegramIds]
      expect(ids).not.toContain("1")
      expect(ids).not.toContain("2")
      expect(ids).not.toContain("3")
      expect(ids).toContain("4")
      for (const [i, id] of [[2, "5"], [3, "6"]] as const) expect(ids.includes(id)).toBe(outs[i]!.ok)
    })

    it("a slow allow never brings back an account revoked meanwhile: its commit is refused and it reports the write as lost", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      await allowPhoneConnect({ telegramId: "2", botId: "7" }, { path })
      const out = await allowPhoneConnect({ telegramId: "3", botId: "7" }, {
        path,
                beforeCommit: () => {
          // A writer that does not take the lock (an editor) withdraws account 1 meanwhile.
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.accounts.phoneConnect.telegramIds = ["2"]
          writeFileSync(path, JSON.stringify(cfg))
        },
      })
      expect(out).toMatchObject({ ok: false })
      expect((out as { reason: string }).reason).toMatch(/lost/)
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "on", telegramIds: ["2"] })
    })

    it("an allow is not applied again over a closure that lands right after its write: it reports the loss and the setting stays closed", async () => {
      const path = tmp()
      let closed = false
      const out = await allowPhoneConnect({ telegramId: "1", botId: "7" }, {
        path,
        // The closure lands ONCE: an allow that tried again would find the file closed and open it again.
        afterSave: () => {
          if (closed) return
          closed = true
          // A writer that does not take the lock closes everything right after our write.
          writeFileSync(path, JSON.stringify({ accounts: { phoneConnect: { enabled: false, telegramIds: [], telegramBotIds: [] } } }))
        },
      })
      expect(out).toMatchObject({ ok: false })
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "off" })
    })

    it("a revoke on a closed setting is not reported done when its write was abandoned: the account is withdrawn from the lists on the retry", async () => {
      const path = tmp()
      writeFileSync(path, JSON.stringify({ accounts: { phoneConnect: { enabled: false, telegramIds: ["1", "2"], telegramBotIds: ["7"] } } }))
      let first = true
      const out = await revokePhoneConnect({ telegramId: "1" }, {
        path,
        beforeCommit: () => {
          if (!first) return
          first = false
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.titler = { model: "theirs" }
          writeFileSync(path, JSON.stringify(cfg))
        },
      })
      expect(out).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(path, "utf8")).accounts.phoneConnect.telegramIds).toEqual(["2"])
    })

    it("revoke --all on a closed setting is not reported done when its write was abandoned: the lists are emptied on the retry", async () => {
      const path = tmp()
      writeFileSync(path, JSON.stringify({ accounts: { phoneConnect: { enabled: false, telegramIds: ["1", "2"], telegramBotIds: ["7"] } } }))
      let first = true
      const out = await revokePhoneConnect({ all: true }, {
        path,
        beforeCommit: () => {
          if (!first) return
          first = false
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.titler = { model: "theirs" }
          writeFileSync(path, JSON.stringify(cfg))
        },
      })
      expect(out).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(path, "utf8")).accounts.phoneConnect.telegramIds).toEqual([])
    })

    it("a revoke during a config_set is not undone by it: the config_set holds the lock, the revoke waits, then both are on disk", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      await allowPhoneConnect({ telegramId: "2", botId: "7" }, { path })
      const { loadConfigStrict } = await import("../../../config/config-strict.js")
      let loaded!: () => void
      const hasRead = new Promise<void>(resolve => { loaded = resolve })
      let proceed!: () => void
      const mayWrite = new Promise<void>(resolve => { proceed = resolve })
      // The config_set reads the file (a copy that still lists both accounts), then works for a while before it writes.
      const setting = configSet({ key: "daemon.label", value: "box-1" }, {
        configPath: () => path,
        loadCfg: async () => { const copy = await loadConfigStrict(path); loaded(); await mayWrite; return copy },
        bootConfig: {},
        events: createRuntimeEvents(),
      })
      await hasRead
      const revoking = revokePhoneConnect({ telegramId: "1" }, { path })
      setTimeout(proceed, 150)
      const [set, revoked] = await Promise.all([setting, revoking])
      expect(set).toMatchObject({ ok: true })
      expect(revoked).toMatchObject({ ok: true })
      const final = JSON.parse(readFileSync(path, "utf8"))
      expect(final.accounts.phoneConnect.telegramIds).toEqual(["2"])
      expect(final.daemon.label).toBe("box-1")
    })

    it("a config_set does not write over a change an editor made between its read and its write: it answers write_failed and the file is the editor's", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      const { loadConfigStrict } = await import("../../../config/config-strict.js")
      const out = await configSet({ key: "daemon.label", value: "box-1" }, {
        configPath: () => path,
        loadCfg: async () => {
          const copy = await loadConfigStrict(path)
          // An editor (it does not take the lock) withdraws the account after the read.
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.accounts.phoneConnect = { enabled: false, telegramIds: [], telegramBotIds: [] }
          writeFileSync(path, JSON.stringify(cfg))
          return copy
        },
        bootConfig: {},
        events: createRuntimeEvents(),
      })
      expect(out).toMatchObject({ ok: false, error: "write_failed" })
      expect(JSON.parse(readFileSync(path, "utf8")).accounts.phoneConnect.telegramIds).toEqual([])
    })

    it("a closure that lands while a revoke is being written is kept: the revoke is applied on top of it", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      await allowPhoneConnect({ telegramId: "2", botId: "7" }, { path })
      let first = true
      const out = await revokePhoneConnect({ telegramId: "1" }, {
        path,
        beforeCommit: async () => {
          if (!first) return
          first = false
          // A writer outside this command (no lock of ours to wait on) closes everything.
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.accounts.phoneConnect = { enabled: false, telegramIds: [], telegramBotIds: [] }
          writeFileSync(path, JSON.stringify(cfg))
        },
      })
      expect(out).toMatchObject({ ok: true, setting: { state: "off" } })
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "off" })
    })

    it("a revoke that is overwritten right after it is written is retried and lands, or is reported", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      await allowPhoneConnect({ telegramId: "2", botId: "7" }, { path })
      const older = readFileSync(path, "utf8")
      let first = true
      const out = await revokePhoneConnect({ telegramId: "1" }, { path, afterSave: () => { if (first) { first = false; writeFileSync(path, older) } } })
      expect(out).toMatchObject({ ok: true, setting: { state: "on", telegramIds: ["2"] } })
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "on", telegramIds: ["2"] })
    })

    it("works on a fresh home: the first allow creates the directory and succeeds", async () => {
      const path = join(tmp(), "..", "fresh-home", "nested", "config.json")
      expect(await allowPhoneConnect({ telegramId: "42", botId: "7" }, { path })).toMatchObject({ ok: true })
      expect(await phoneConnectStatus(path)).toMatchObject({ state: "on", telegramIds: ["42"] })
    })

    it("leaves no temporary file behind, and the lock of an earlier command is not in the way", async () => {
      const path = tmp()
      expect(await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })).toMatchObject({ ok: true })
      expect(await revokePhoneConnect({ telegramId: "1" }, { path })).toMatchObject({ ok: true })
      expect(readdirSync(dirname(path)).filter(n => n.endsWith(".tmp"))).toEqual([])
    })

    it("a write is only committed over the bytes that were read: a file changed in between is not overwritten", async () => {
      const path = tmp()
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path })
      const seen: string[] = []
      let first = true
      // Another writer changes an unrelated key between our read and our commit; ours must be applied on top of it, not over it.
      const out = await revokePhoneConnect({ telegramId: "1" }, {
        path,
        beforeCommit: () => {
          if (!first) return
          first = false
          const cfg = JSON.parse(readFileSync(path, "utf8"))
          cfg.titler = { model: "theirs" }
          writeFileSync(path, JSON.stringify(cfg))
          seen.push("changed")
        },
      })
      expect(seen).toEqual(["changed"])
      expect(out).toMatchObject({ ok: true, setting: { state: "off" } })
      const final = JSON.parse(readFileSync(path, "utf8"))
      expect(final.titler).toEqual({ model: "theirs" })
      expect(final.accounts.phoneConnect.telegramIds).toEqual([])
    })

    it("records distinct fixed reasons for a refused input, an unusable setting and a lost write", async () => {
      const path = tmp()
      const lines: Array<Record<string, unknown>> = []
      const audit = { record: (e: unknown) => { lines.push(e as Record<string, unknown>) } }
      await allowPhoneConnect({ telegramId: "x", botId: "7" }, { path, audit })
      writeFileSync(path, "{ broken")
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path, audit })
      writeFileSync(path, JSON.stringify({ accounts: { phoneConnect: "wide" } }))
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path, audit })
      writeFileSync(path, JSON.stringify({}))
      const keep = readFileSync(path, "utf8")
      await allowPhoneConnect({ telegramId: "1", botId: "7" }, { path, audit, afterSave: () => writeFileSync(path, keep) })
      expect(lines.map(l => l.reason)).toEqual(["invalid_input", "invalid_setting", "invalid_setting", "write_lost"])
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
        JSON.stringify({ action: "allow", ok: false, reason: "invalid_input" }),
      ])
    })
  })
})
