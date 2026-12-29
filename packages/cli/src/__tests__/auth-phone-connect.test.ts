/** `agentproto auth phone-connect allow|revoke|status`, driven through `runAuth`, against a throwaway `AGENTPROTO_HOME` (never the real configuration). */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runAuth } from "../commands/auth.js"

let home: string
const prevHome = process.env["AGENTPROTO_HOME"]
let out = ""
let err = ""

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agp-phone-connect-"))
  process.env["AGENTPROTO_HOME"] = home
  out = ""
  err = ""
  vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => { out += String(c); return true })
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => { err += String(c); return true })
})
afterEach(() => {
  vi.restoreAllMocks()
  if (prevHome === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prevHome
  rmSync(home, { recursive: true, force: true })
})

const run = (...args: string[]) => runAuth(["phone-connect", ...args])
const config = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { accounts?: { phoneConnect?: unknown } }

describe("agentproto auth phone-connect", () => {
  it("is closed until the operator allows an account, then reports it", async () => {
    expect(await run("status", "--json")).toBe(0)
    expect(JSON.parse(out)).toEqual({ state: "off" })
    out = ""
    expect(await run("allow", "--telegram-id", "42", "--bot-id", "7000000001")).toBe(0)
    expect(config().accounts?.phoneConnect).toEqual({ enabled: true, telegramIds: ["42"], telegramBotIds: ["7000000001"] })
    expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600)
    out = ""
    expect(await run("status", "--json")).toBe(0)
    expect(JSON.parse(out)).toEqual({ state: "on", telegramIds: ["42"], telegramBotIds: ["7000000001"] })
  })

  it("revoke withdraws one account or all of them, and the setting reads off", async () => {
    await run("allow", "--telegram-id", "42", "--bot-id", "7000000001")
    await run("allow", "--telegram-id", "43", "--bot-id", "7000000001")
    expect(await run("revoke", "--telegram-id", "42")).toBe(0)
    expect(config().accounts?.phoneConnect).toMatchObject({ enabled: true, telegramIds: ["43"] })
    expect(await run("revoke", "--all")).toBe(0)
    expect(config().accounts?.phoneConnect).toMatchObject({ enabled: false, telegramIds: [] })
    out = ""
    await run("status")
    expect(out).toContain("phone connection: off")
  })

  it("allow shows the account id and the final lists; revoke of the last account clears the bots; allow after that starts clean", async () => {
    await run("allow", "--telegram-id", "42", "--bot-id", "7000000001")
    expect(out).toContain("Telegram account id 42 is now allowed")
    expect(out).toContain("allowed Telegram account ids: 42; bot ids: 7000000001")
    out = ""
    await run("revoke", "--telegram-id", "42")
    expect(out).toContain("no account is allowed")
    expect(config().accounts?.phoneConnect).toEqual({ enabled: false, telegramIds: [], telegramBotIds: [] })
    await run("allow", "--telegram-id", "43", "--bot-id", "7000000002")
    expect(config().accounts?.phoneConnect).toEqual({ enabled: true, telegramIds: ["43"], telegramBotIds: ["7000000002"] })
  })

  it("refuses to touch a config.json that exists but cannot be read, and leaves it as it is", async () => {
    const path = join(home, "config.json")
    writeFileSync(path, '{ "daemon": { "port": 1234 ')
    expect(await run("allow", "--telegram-id", "42", "--bot-id", "7000000001")).toBe(1)
    expect(await run("revoke", "--all")).toBe(1)
    expect(err).toContain("nothing was written")
    expect(readFileSync(path, "utf8")).toBe('{ "daemon": { "port": 1234 ')
    expect(await run("status", "--json")).toBe(1)
    expect(JSON.parse(out)).toMatchObject({ state: "invalid" })
  })

  it("records allow and revoke in the audit log, owner-only, with no more than time, action and account id", async () => {
    await run("allow", "--telegram-id", "42", "--bot-id", "7000000001")
    await run("revoke", "--telegram-id", "42")
    const file = join(home, "phone-connect", "audit.log")
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const rows = readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)
    expect(rows.map(r => [r.action, r.ok, r.telegramUserId])).toEqual([["allow", true, "42"], ["revoke", true, "42"]])
    expect(readFileSync(file, "utf8")).not.toContain("7000000001")
  })

  it("refuses wrong input without writing anything", async () => {
    expect(await run("allow", "--telegram-id", "42")).toBe(2)
    expect(await run("allow", "--telegram-id", "4x", "--bot-id", "1")).toBe(1)
    expect(await run("allow", "--telegram-id", "42", "--bot-id", "bot")).toBe(1)
    expect(await run("revoke")).toBe(2)
    expect(await run("revoke", "--all", "--telegram-id", "42")).toBe(2)
    expect(await run("nope")).toBe(2)
    expect(await run("allow", "--telegram-id", "42", "--bot-id", "1", "--bogus")).toBe(2)
    expect(() => readFileSync(join(home, "config.json"))).toThrow()
  })

  it("prints its help, and the auth help lists it", async () => {
    expect(await run("--help")).toBe(0)
    expect(out).toContain("allow --telegram-id")
    out = ""
    expect(await runAuth(["--help"])).toBe(0)
    expect(out).toContain("auth phone-connect")
  })
})
