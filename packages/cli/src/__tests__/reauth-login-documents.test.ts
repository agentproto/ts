/**
 * The file/keychain-backed re-login adapters (Claude Code, Codex): how
 * each login document is read, which state it yields, and what `verify` can
 * and cannot claim. Fixtures carry fake tokens and example.test identities.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { profileAuthStatus, registerReauthAdapter, unregisterReauthAdapter } from "@agentproto/auth"
import { createClaudeCodeReauthAdapter, parseClaudeCodeLogin } from "../reauth/claude-code.js"
import { createCodexReauthAdapter, parseCodexLogin, readCodexDevicePrompt, readCodexLoginFailure } from "../reauth/codex.js"

// verify() reads the wall clock, so fixtures are relative to it
const NOW = Math.floor(Date.now() / 1000) * 1000
const HOUR = 3_600_000
const jwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`

const claudeDoc = (over: Record<string, unknown> = {}) => ({
  claudeAiOauth: { accessToken: "sk-FAKE-claude-1", refreshToken: "rt-FAKE-1", expiresAt: NOW + 48 * HOUR, ...over },
})
const codexDoc = (over: { exp?: number; account_id?: string; refresh?: boolean } = {}) => ({
  tokens: {
    access_token: jwt({ exp: Math.floor((over.exp ?? NOW + 48 * HOUR) / 1000) }),
    ...(over.refresh === false ? {} : { refresh_token: "rt-FAKE-2" }),
    account_id: over.account_id ?? "acct_codex_1",
  },
})
describe("login document parsers", () => {
  it("claude: access token expiry in ms, refresh token presence, no account id", () => {
    expect(parseClaudeCodeLogin(claudeDoc())).toMatchObject({ expiresAtMs: NOW + 48 * HOUR, hasRefreshToken: true })
    expect(parseClaudeCodeLogin(JSON.stringify(claudeDoc({ refreshToken: undefined })))).toMatchObject({ hasRefreshToken: false })
    expect(() => parseClaudeCodeLogin({})).toThrow(/accessToken/)
  })
  it("codex: expiry from the JWT exp, account id from the document", () => {
    expect(parseCodexLogin(codexDoc())).toMatchObject({ expiresAtMs: NOW + 48 * HOUR, accountId: "acct_codex_1", hasRefreshToken: true })
    expect(() => parseCodexLogin({ tokens: {} })).toThrow(/access_token/)
  })
})

describe("inspect", () => {
  afterEach(() => {
    unregisterReauthAdapter("codex")
  })

  it("claude: an expired access token is expired, because nothing renews it for agentproto", async () => {
    const a = createClaudeCodeReauthAdapter(async () => claudeDoc({ expiresAt: NOW - HOUR }))
    const info = await a.inspect({ source: a.source })
    expect(info).toMatchObject({ loggedIn: true, expiresAtMs: NOW - HOUR })
    expect(info.selfRefreshing).toBeUndefined()
  })
  it("codex: the workspace comes from the id token when the document has no account id", () => {
    const { account_id: _none, ...tokens } = codexDoc().tokens
    const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "ws_claim" } })).toString("base64url")
    expect(parseCodexLogin({ tokens: { ...tokens, id_token: `h.${claims}.s` } }).accountId).toBe("ws_claim")
  })

  it("codex: a refresh token makes the state unknown, with the expiry still shown", async () => {
    const a = createCodexReauthAdapter(async () => codexDoc({ exp: NOW - HOUR }))
    registerReauthAdapter(a)
    const st = await profileAuthStatus({ id: "p", endpoint: "e", method: "oauth-bearer", source: a.source }, { now: NOW })
    expect(st.state).toBe("unknown")
    expect(st.expiresAt).toBe(new Date(NOW - HOUR).toISOString())
    expect(st.note).toMatch(/renews this access token itself/)
  })
  it("nothing stored, an unreadable or malformed document: not logged in, with the reason", async () => {
    const none = await createCodexReauthAdapter(async () => undefined).inspect({ source: "codex" })
    expect(none).toMatchObject({ loggedIn: false })
    expect(none.note).toMatch(/no Codex login is stored/)
    const bad = await createClaudeCodeReauthAdapter(async () => ({ nope: 1 })).inspect({ source: "claude-code-oauth" })
    expect(bad.loggedIn).toBe(false)
    expect(bad.note).toMatch(/not usable/)
    const boom = await createCodexReauthAdapter(async () => {
      throw new Error("keychain locked")
    }).inspect({ source: "codex" })
    expect(boom.note).toMatch(/keychain locked/)
  })
  it("never returns a token", async () => {
    const info = await createClaudeCodeReauthAdapter(async () => claudeDoc()).inspect({ source: "claude-code-oauth" })
    expect(JSON.stringify(info)).not.toContain("sk-FAKE-claude-1")
    expect(JSON.stringify(info)).not.toContain("rt-FAKE-1")
  })
})

describe("plan", () => {
  const target = { source: "x" }
  it("claude and codex delegate to their own CLI login", () => {
    expect(createClaudeCodeReauthAdapter().plan(target, { loggedIn: true })).toMatchObject({ kind: "command", command: "claude", args: ["auth", "login"] })
    expect(createCodexReauthAdapter().plan(target, { loggedIn: true })).toMatchObject({ kind: "command", command: "codex", args: ["login"] })
  })
})

describe("verify", () => {
  const target = { source: "codex" }
  async function run(before: unknown, after: unknown, make = createCodexReauthAdapter) {
    let current = before
    const a = make(async () => current)
    const info = await a.inspect(target)
    current = after
    return a.verify(target, info)
  }

  it("verified: the login was replaced, is for the same account and is not expired", async () => {
    const v = await run(codexDoc({ exp: NOW - HOUR, refresh: false }), codexDoc({ exp: NOW + 72 * HOUR }))
    expect(v.status).toBe("verified")
    expect(v.checked.join("\n")).toMatch(/replaced/)
    expect(v.checked.join("\n")).toMatch(/same account as before/)
  })
  it("always says the provider's acceptance of the new login was not exercised", async () => {
    const v = await run(codexDoc({ exp: NOW - HOUR }), codexDoc({ exp: NOW + 72 * HOUR }))
    expect(v.notChecked.join("\n")).toMatch(/provider accepts the new login/)
  })
  it("failed: nothing changed in the document", async () => {
    const same = codexDoc({ exp: NOW - HOUR })
    const v = await run(same, same)
    expect(v.status).toBe("failed")
    expect(v.problems.join("\n")).toMatch(/did not change/)
  })
  it("failed: the login is for a different account", async () => {
    const v = await run(codexDoc({ exp: NOW - HOUR }), codexDoc({ exp: NOW + 72 * HOUR, account_id: "acct_codex_2" }))
    expect(v.status).toBe("failed")
    expect(v.problems.join("\n")).toMatch(/different account/)
  })
  it("failed: no login is stored afterwards", async () => {
    const v = await run(codexDoc(), undefined)
    expect(v.status).toBe("failed")
  })
  it("failed: a claude login that is still expired afterwards", async () => {
    const v = await run(claudeDoc({ expiresAt: NOW - 2 * HOUR }), claudeDoc({ accessToken: "sk-FAKE-claude-2", expiresAt: NOW - HOUR }), createClaudeCodeReauthAdapter)
    expect(v.status).toBe("failed")
    expect(v.problems.join("\n")).toMatch(/already expired/)
  })
  it("claude carries no account id: says it could not check which account", async () => {
    const v = await run(claudeDoc({ expiresAt: NOW - HOUR }), claudeDoc({ accessToken: "sk-FAKE-claude-2" }), createClaudeCodeReauthAdapter)
    expect(v.status).toBe("verified")
    expect(v.notChecked.join("\n")).toMatch(/which account was meant/)
  })
  it("a first login (none stored before) verifies as new", async () => {
    const v = await run(undefined, codexDoc())
    expect(v.status).toBe("verified")
    expect(v.checked.join("\n")).toMatch(/now exists where none was stored/)
  })
})


describe("codex: a profile with its own login home", () => {
  const withHome = (dir: string) => ({
    source: "codex",
    profile: { id: "codex-solo", endpoint: "openai", method: "oauth-bearer" as const, source: "codex", codexHome: dir },
  })
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reauth-codex-home-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("inspect reads <codexHome>/auth.json, not the default login", async () => {
    writeFileSync(join(dir, "auth.json"), JSON.stringify(codexDoc({ account_id: "acct_solo" })))
    const info = await createCodexReauthAdapter().inspect(withHome(dir))
    expect(info).toMatchObject({ loggedIn: true, id: "acct_solo" })
  })

  it("inspect reports no login when that home is empty", async () => {
    const info = await createCodexReauthAdapter().inspect(withHome(dir))
    expect(info.loggedIn).toBe(false)
  })

  it("the login command runs with CODEX_HOME set to that home", () => {
    const plan = createCodexReauthAdapter().plan(withHome(dir), { loggedIn: false })
    expect(plan).toMatchObject({ kind: "command", command: "codex", args: ["login"], env: { CODEX_HOME: dir } })
    expect(plan.kind === "command" && plan.description).toContain(dir)
  })

  it("without a codexHome the plan is unchanged (no env)", () => {
    const plan = createCodexReauthAdapter().plan({ source: "codex" }, { loggedIn: true })
    expect(plan).not.toHaveProperty("env")
  })
})

describe("codex: signing in with a device code", () => {
  // Shape of `codex login --device-auth`, with a fake code.
  const PRINTED =
    "\nWelcome to Codex [v0.0.0]\nOpenAI's command-line coding agent\n\n" +
    "Follow these steps to sign in with ChatGPT using device code authorization:\n\n" +
    "1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n" +
    "2. Enter this one-time code (expires in 15 minutes)\n   FAKE-C0DE1\n\nDevice codes are a common phishing target.\n"

  it("reads the link and the code once both are printed", () => {
    expect(readCodexDevicePrompt(PRINTED)).toMatchObject({ url: "https://auth.openai.com/codex/device", userCode: "FAKE-C0DE1" })
    expect(readCodexDevicePrompt(PRINTED.slice(0, PRINTED.indexOf("2. Enter")))).toBeUndefined()
  })
  it("never relays an address that is not OpenAI's", () => {
    for (const host of ["auth.example.test", "auth.openai.com.example.test", "notopenai.com"]) {
      expect(readCodexDevicePrompt(PRINTED.replace("auth.openai.com", host))).toBeUndefined()
    }
  })
  it("names a refused device code, a code nobody approved, and an unreachable provider", () => {
    const code = (o: string) => readCodexLoginFailure(o)?.code
    expect(code("Error: device code login is not enabled for this Codex server. Use the browser login or verify the server URL.")).toBe("device_code_disabled")
    expect(code("device auth timed out after 15 minutes")).toBe("expired")
    expect(code("error sending request for url")).toBe("network")
    expect(code("something else")).toBeUndefined()
  })
  it("is what a machine without a browser runs, in the target's own home", () => {
    const a = createCodexReauthAdapter()
    const target = { source: "codex", codexHome: "/h/work" }
    expect(a.plan(target, { loggedIn: false }, { headless: true })).toMatchObject({ args: ["login", "--device-auth"], env: { CODEX_HOME: "/h/work" }, ensureDir: "/h/work" })
    expect(a.plan(target, { loggedIn: false }, { headless: false })).toMatchObject({ args: ["login"] })
    expect(a.headless!(target, { loggedIn: false })).toMatchObject({ args: ["login", "--device-auth"], env: { CODEX_HOME: "/h/work" }, lifetimeMs: 900_000 })
  })
  it("a login for another workspace than the profile's fails, even as a first login", async () => {
    const a = createCodexReauthAdapter(async () => codexDoc({ account_id: "ws_other" }))
    const profile = { id: "p", endpoint: "openai", method: "oauth-bearer" as const, source: "codex", codexHome: "/h", subaccount: { kind: "workspace", id: "ws_mine" } }
    const v = await a.verify({ source: "codex", profile }, { loggedIn: false })
    expect(v.status).toBe("failed")
    expect(v.problems.join()).toMatch(/different workspace/)
  })
  it("a damaged login file is reported without quoting it", async () => {
    const info = await createCodexReauthAdapter(async () => '{"tokens":{"access_token":FAKE-SECRET').inspect({ source: "codex" })
    expect(info).toMatchObject({ loggedIn: false })
    expect(info.note).not.toContain("FAKE")
  })
})
