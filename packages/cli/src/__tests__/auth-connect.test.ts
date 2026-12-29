/**
 * `agentproto auth connect` against a stand-in daemon, and the login `auth
 * reauth` picks on a machine without a browser. Codes and ids are made up.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { Readable } from "node:stream"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerReauthAdapter, unregisterReauthAdapter } from "@agentproto/auth"
import { runAuth } from "../commands/auth.js"
import { createCodexReauthAdapter } from "../reauth/codex.js"
import { setReauthRunDepsForTests } from "../reauth/run.js"

let server: Server
let home: string
let answers: Array<[number, unknown]>
let seen: Array<{ method: string; url: string; auth: string | undefined; body: string }>
let out: string
let err: string

const view = (over: object) => ({ login: { id: "login_1", displayName: "Codex", source: "codex", state: "starting", ...over } })

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "auth-connect-"))
  answers = []
  seen = []
  out = err = ""
  server = createServer(async (req, res) => {
    let body = ""
    for await (const c of req) body += c
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body })
    const [status, answer] = answers.shift() ?? [500, {}]
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer))
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  vi.stubEnv("AGENTPROTO_DAEMON_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  vi.stubEnv("AGENTPROTO_DAEMON_TOKEN", "FAKE-TOKEN")
  vi.spyOn(process.stdout, "write").mockImplementation(c => ((out += String(c)), true))
  vi.spyOn(process.stderr, "write").mockImplementation(c => ((err += String(c)), true))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  setReauthRunDepsForTests(undefined)
  unregisterReauthAdapter("codex")
  await new Promise(r => server.close(r))
  rmSync(home, { recursive: true, force: true })
})

describe("auth connect", () => {
  it("start --wait shows the link and code, then the account", async () => {
    answers = [
      [202, view({})],
      [200, view({ state: "waiting", prompt: { url: "https://auth.openai.com/codex/device", userCode: "FAKE-CODE", instructions: "Open it." } })],
      [200, view({ state: "succeeded", result: { account: { id: "ws_1" }, loginExpiresAt: null, checked: ["stored"], notChecked: [], sideEffects: [] } })],
    ]
    expect(await runAuth(["connect", "start", "codex", "--codex-home", "/h/work", "--replace", "--wait"])).toBe(0)
    expect(seen[0]).toMatchObject({ method: "POST", url: "/auth/logins", auth: "Bearer FAKE-TOKEN" })
    expect(JSON.parse(seen[0]!.body)).toEqual({ target: "codex", codexHome: "/h/work", replace: true })
    expect(out).toMatch(/link: https:\/\/auth\.openai\.com\/codex\/device\n {2}code: FAKE-CODE/)
    expect(out).toMatch(/succeeded\n {2}account: ws_1/)
  }, 15_000)

  it("input sends the code read on stdin, and shows it nowhere", async () => {
    vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from(["\nFAKE-PASTED#s\n"]) as never)
    answers = [[200, view({ state: "confirming" })]]
    expect(await runAuth(["connect", "input", "login_1"])).toBe(0)
    expect(seen[0]).toMatchObject({ method: "POST", url: "/auth/logins/login_1/input" })
    expect(JSON.parse(seen[0]!.body)).toEqual({ text: "FAKE-PASTED#s" })
    expect(out).toContain("confirming")
    expect(out + err).not.toContain("FAKE-PASTED")
  })

  it("a failed login exits 1 with the reason; status and cancel address one operation", async () => {
    answers = [
      [202, view({ state: "failed", error: { code: "device_code_disabled", message: "turn it on" } })],
      [200, view({ state: "waiting" })],
      [200, view({ state: "cancelled" })],
      [200, { logins: [] }],
    ]
    expect(await runAuth(["connect", "start", "codex", "--wait"])).toBe(1)
    expect(out).toContain("device_code_disabled: turn it on")
    expect(await runAuth(["connect", "status", "login_1", "--json"])).toBe(0)
    expect(await runAuth(["connect", "cancel", "login_1"])).toBe(0)
    expect(await runAuth(["connect", "status"])).toBe(0)
    expect(seen.slice(1).map(s => `${s.method} ${s.url}`)).toEqual([
      "GET /auth/logins/login_1",
      "DELETE /auth/logins/login_1",
      "GET /auth/logins",
    ])
  })

  it("refusals: an existing login, a daemon that has no such route, bad usage", async () => {
    answers = [
      [409, { error: "login_exists", message: "already stored." }],
      [404, { error: "not_found", path: "/auth/logins" }],
    ]
    expect(await runAuth(["connect", "start", "codex"])).toBe(1)
    expect(err).toContain("already stored. Pass --replace.")
    expect(await runAuth(["connect", "start", "codex"])).toBe(1)
    expect(err).toContain("update agentproto")
    expect(await runAuth(["connect", "start"])).toBe(2)
    expect(await runAuth(["connect", "nope", "x"])).toBe(2)
  })
})

describe("auth reauth codex picks the login the machine can do", () => {
  async function argsRun(...flags: string[]): Promise<string[] | undefined> {
    let args: string[] | undefined
    registerReauthAdapter(createCodexReauthAdapter(async () => undefined))
    setReauthRunDepsForTests({ runLogin: async plan => ((args = plan.args), 1) })
    await runAuth(["reauth", "codex", ...flags])
    return args
  }
  it("a device code over SSH, the browser otherwise, and either on request", async () => {
    vi.stubEnv("SSH_TTY", "")
    vi.stubEnv("SSH_CONNECTION", "")
    vi.stubEnv("DISPLAY", ":0")
    expect(await argsRun()).toEqual(["login"])
    expect(await argsRun("--headless")).toEqual(["login", "--device-auth"])
    vi.stubEnv("SSH_CONNECTION", "192.0.2.1 1 192.0.2.2 22")
    expect(await argsRun()).toEqual(["login", "--device-auth"])
    expect(await argsRun("--browser")).toEqual(["login"])
    expect(await argsRun("--browser", "--headless")).toBeUndefined()
  })
})

describe("describeLogin", () => {
  it("says when an earlier code no longer works", async () => {
    const { describeLogin } = await import("../reauth/connect.js")
    const text = describeLogin({
      id: "login_x",
      source: "codex",
      displayName: "Codex",
      state: "waiting",
      startedAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:01:00.000Z",
      prompt: { url: "https://login.example.test", userCode: "NEW-CODE2", instructions: "enter it" },
      notice: "The connection dropped, so the earlier code no longer works.",
    })
    expect(text).toContain("code: NEW-CODE2")
    expect(text).toContain("note: The connection dropped, so the earlier code no longer works.")
  })
})
