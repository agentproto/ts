/**
 * What happens to a Codex login that is already there. A stand-in `codex` does
 * what the real one does: `login --device-auth` deletes auth.json as soon as it
 * starts, then writes the new one in CODEX_HOME. The real adapter, the real
 * files and the real operation run; every value is fake.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LoginOperations, registerReauthAdapter, unregisterReauthAdapter } from "@agentproto/auth"
import { runAuth } from "../commands/auth.js"
import { createCodexReauthAdapter } from "../reauth/codex.js"
import { stageCodexLogin } from "../reauth/codex-staging.js"

const login = (token: string, account = "ws_1") =>
  JSON.stringify({ tokens: { access_token: `FAKE-${token}`, refresh_token: "FAKE-r", account_id: account } })
const API_KEY = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "FAKE-KEY" })

let root: string
let home: string
let ops: LoginOperations
const authFile = () => join(home, "auth.json")
const stored = () => readFileSync(authFile(), "utf8")
const leftovers = () => readdirSync(home).filter(n => n.startsWith(".agentproto-login-"))

/** `then`: approve, fail, or wait for ever once started. */
function fakeCodex(then: "approve" | "fail" | "wait", account = "ws_1") {
  const script = `#!${process.execPath}
const fs = require("fs"), f = process.env.CODEX_HOME + "/auth.json"
fs.rmSync(f, { force: true })
console.log("open\\n   https://auth.openai.com/codex/device\\n\\n   FAKE-C0DE1\\n")
const then = ${JSON.stringify(then)}
if (then === "fail") process.exit(1)
if (then === "wait") setInterval(() => {}, 1000)
if (then === "approve") fs.writeFileSync(f, ${JSON.stringify(login("new", account))}, { mode: 0o600 })
`
  writeFileSync(join(root, "bin", "codex"), script, { mode: 0o755 })
}
const until = (id: string, state: string) => vi.waitFor(() => expect(ops.get(id).state).toBe(state), { timeout: 15_000 })
const cleaned = () => vi.waitFor(() => expect(leftovers()).toEqual([]), { timeout: 15_000 })

describe.skipIf(process.platform === "win32")("a Codex login that is already there", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codex-staged-"))
    home = join(root, "codex")
    mkdirSync(home, { mode: 0o700 })
    mkdirSync(join(root, "bin"))
    vi.stubEnv("HOME", root)
    vi.stubEnv("CODEX_HOME", home)
    vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH}`)
    registerReauthAdapter(createCodexReauthAdapter())
    ops = new LoginOperations()
  })
  afterEach(() => {
    unregisterReauthAdapter("codex")
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ["a login", login("old")],
    ["an API key", API_KEY],
    ["a damaged file", '{"tokens":{"access_token":FAKE-SECRET'],
    ["an empty file", ""],
  ])("%s is refused without `replace`, and left as it is", async (_name, content) => {
    fakeCodex("approve")
    writeFileSync(authFile(), content)
    const refusal = await ops.start("codex").catch(e => e)
    expect(refusal).toMatchObject({ code: "login_exists" })
    expect(refusal.message).not.toContain("FAKE")
    expect(stored()).toBe(content)
  })

  it.skipIf(process.getuid?.() === 0)("a file that cannot be opened is refused without `replace`", async () => {
    writeFileSync(authFile(), login("old"))
    chmodSync(authFile(), 0o000)
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "login_exists", message: expect.stringContaining("EACCES") })
    chmodSync(authFile(), 0o600)
    expect(stored()).toBe(login("old"))
  })

  it("a link to a file that is gone is refused too", async () => {
    symlinkSync(join(root, "gone"), authFile())
    await expect(ops.start("codex")).rejects.toMatchObject({ code: "login_exists" })
  })

  it.each([["login", login("old")], ["API key", API_KEY]])("with `replace`, a cancelled login keeps the %s", async (_n, content) => {
    fakeCodex("wait")
    writeFileSync(authFile(), content)
    const { id } = await ops.start("codex", { replace: true })
    await until(id, "waiting")
    expect(statSync(join(home, leftovers()[0]!)).mode & 0o777).toBe(0o700)
    ops.cancel(id)
    await cleaned()
    expect(stored()).toBe(content)
  })

  it("with `replace`, a login that fails or is for another account keeps the previous one", async () => {
    writeFileSync(authFile(), login("old"))
    fakeCodex("fail")
    const failed = await ops.start("codex", { replace: true })
    await until(failed.id, "failed")
    await cleaned()
    fakeCodex("approve", "ws_other")
    const other = await ops.start("codex", { replace: true })
    await until(other.id, "failed")
    expect(ops.get(other.id).error!.message).toMatch(/different account.*unchanged/)
    await cleaned()
    expect(stored()).toBe(login("old"))
  })

  it("with `replace`, an approved login takes its place, owner-only, and nothing is left aside", async () => {
    fakeCodex("approve")
    writeFileSync(authFile(), login("old"))
    chmodSync(home, 0o755)
    const { id } = await ops.start("codex", { replace: true })
    await until(id, "succeeded")
    expect(stored()).toBe(login("new"))
    expect(statSync(authFile()).mode & 0o777).toBe(0o600)
    expect(ops.get(id).result!.sideEffects.join()).toMatch(/mode 755/)
    await cleaned()
  })

  it("a login stored meanwhile by someone else is not overwritten when none was to be replaced", async () => {
    const staged = await stageCodexLogin({ source: "codex" })
    writeFileSync(authFile(), login("meanwhile"))
    writeFileSync(join(staged.env.CODEX_HOME!, "auth.json"), login("new"))
    await expect(staged.install({ replace: false })).rejects.toMatchObject({ code: "login_exists" })
    await staged.discard()
    expect(stored()).toBe(login("meanwhile"))
  })

  it("Codex set to keep its login elsewhere is refused with the reason, before anything runs", async () => {
    fakeCodex("approve")
    writeFileSync(join(home, "config.toml"), 'model = "x"\ncli_auth_credentials_store = "keyring"\n')
    await expect(ops.start("codex", { replace: true })).rejects.toMatchObject({ code: "headless_unsupported", message: expect.stringContaining("keyring") })
    expect(existsSync(authFile())).toBe(false)
  })

  it("a workspace this Codex does not allow is not put in place", async () => {
    fakeCodex("approve")
    writeFileSync(join(home, "config.toml"), 'forced_chatgpt_workspace_id = ["ws_9"]\n')
    const { id } = await ops.start("codex")
    await until(id, "failed")
    expect(ops.get(id).error!.message).toContain("forced_chatgpt_workspace_id")
    expect(existsSync(authFile())).toBe(false)
  })

  it.each(["--headless", "--browser"])("`auth reauth codex %s` keeps the previous login when it fails, and replaces it when it works", async flag => {
    let out = ""
    vi.spyOn(process.stdout, "write").mockImplementation(c => ((out += String(c)), true))
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    writeFileSync(authFile(), login("old"))
    fakeCodex("fail")
    expect(await runAuth(["reauth", "codex", flag])).toBe(1)
    expect(stored()).toBe(login("old"))
    fakeCodex("approve")
    expect(await runAuth(["reauth", "codex", flag])).toBe(0)
    expect(stored()).toBe(login("new"))
    expect(out).toContain("made aside")
    expect(leftovers()).toEqual([])
  })
})
