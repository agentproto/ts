import { execFile } from "node:child_process"
import { loginEnv, type LoginFailure, type LoginPrompt } from "@agentproto/auth"
import { NothingStoredError, readRecipeLoginJson } from "@agentproto/secrets/provision/recipe"
import {
  asRecord,
  createLoginDocumentAdapter,
  parseJsonDocument,
  type LoginDocument,
  type LoginDocumentSource,
} from "./login-document.js"

export const CLAUDE_CODE_OAUTH_SOURCE = "claude-code-oauth"

/** How long an unanswered login is kept. Ours: the program gives no limit. */
const LOGIN_LIFETIME_MS = 10 * 60_000
const STATUS_TIMEOUT_MS = 15_000

export function parseClaudeCodeLogin(raw: unknown): LoginDocument {
  const oauth = asRecord(asRecord(parseJsonDocument(raw)).claudeAiOauth)
  if (typeof oauth.accessToken !== "string" || oauth.accessToken === "") throw new Error("no claudeAiOauth.accessToken")
  return {
    secret: oauth.accessToken,
    ...(typeof oauth.expiresAt === "number" ? { expiresAtMs: oauth.expiresAt } : {}),
    hasRefreshToken: typeof oauth.refreshToken === "string" && oauth.refreshToken !== "",
  }
}

/** `claude auth status --json`: who is logged in and until when. It holds no token. */
export function parseClaudeAuthStatus(stdout: string): Awaited<ReturnType<NonNullable<LoginDocumentSource["describe"]>>> {
  let s: Record<string, unknown>
  try {
    s = asRecord(JSON.parse(stdout))
  } catch {
    return undefined
  }
  if (typeof s.loggedIn !== "boolean") return undefined
  const ends = typeof s.loginExpiresAt === "string" ? Date.parse(s.loginExpiresAt) : NaN
  return {
    loggedIn: s.loggedIn,
    ...(typeof s.authMethod === "string" && /^[\w.-]{1,40}$/.test(s.authMethod) ? { method: s.authMethod } : {}),
    ...(typeof s.orgId === "string" && s.orgId !== "" ? { accountId: s.orgId } : {}),
    ...(typeof s.email === "string" && s.email !== "" ? { accountLabel: s.email } : {}),
    ...(Number.isFinite(ends) ? { expiresAtMs: ends } : {}),
  }
}

const isClaudeHost = (host: string) => /^(?:[a-z0-9-]+\.)*(?:claude\.ai|claude\.com|anthropic\.com)$/.test(host)

/** The link `claude auth login` prints. Only an Anthropic address is ever relayed. */
export function readClaudeLoginPrompt(output: string): LoginPrompt | undefined {
  for (const [url] of output.matchAll(/https:\/\/[^\s"'<>]+(?=\s)/g)) {
    if (!URL.canParse(url) || !isClaudeHost(new URL(url).hostname)) continue
    return {
      url,
      expectsInput: true,
      instructions: "Open the link on any device, sign in with the Claude account to use, and bring back the code the page shows.",
    }
  }
  return undefined
}

/** The code as the page shows it (`code#state`), or the address of that page. */
export function readClaudeLoginCode(pasted: string): string | undefined {
  let code = pasted
  if (/^https?:/i.test(pasted)) {
    if (!URL.canParse(pasted)) return undefined
    const url = new URL(pasted)
    const [value, state] = [url.searchParams.get("code"), url.searchParams.get("state")]
    if (url.protocol !== "https:" || !isClaudeHost(url.hostname) || !value) return undefined
    code = state ? `${value}#${state}` : value
  }
  return /^[\x21-\x7e]{8,}$/.test(code) ? code : undefined
}

export function readClaudeLoginFailure(output: string): LoginFailure | undefined {
  if (/code wasn.t accepted|invalid (?:authorization )?code/i.test(output)) {
    return {
      code: "code_refused",
      message: "Claude did not accept the code: it may be incomplete, already used or too old. Start again to get a new link.",
    }
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network error/i.test(output)) {
    return { code: "network", message: "Claude Code could not reach Anthropic. Check this machine's network access." }
  }
  return undefined
}

/** Claude Code's login (macOS Keychain, else `~/.claude/.credentials.json`). */
export function createClaudeCodeReauthAdapter(
  read: () => Promise<unknown | undefined> = readLogin,
  describe: NonNullable<LoginDocumentSource["describe"]> = readAuthStatus,
) {
  return createLoginDocumentAdapter({
    source: CLAUDE_CODE_OAUTH_SOURCE,
    aliases: ["claude-code", "claude", "anthropic"],
    displayName: "Claude Code",
    parse: parseClaudeCodeLogin,
    read,
    describe,
    login: {
      kind: "command",
      command: "claude",
      args: ["auth", "login"],
      description: "claude auth login (opens a browser; sign in with the Claude account to use)",
    },
    headless: () => ({
      command: "claude",
      args: ["auth", "login"],
      description: "claude auth login",
      // The link is relayed: no page opens on this machine, where nobody may be.
      ...(process.platform === "win32" ? {} : { env: { BROWSER: "true" } }),
      lifetimeMs: LOGIN_LIFETIME_MS,
      readPrompt: readClaudeLoginPrompt,
      readFailure: readClaudeLoginFailure,
      readInput: readClaudeLoginCode,
    }),
    // Sessions use this login directly and Claude Code renews it.
    selfRefreshing: true,
    identityNote: "Claude Code did not say which account the login is for",
  })
}

async function readLogin(): Promise<unknown | undefined> {
  try {
    return await readRecipeLoginJson(CLAUDE_CODE_OAUTH_SOURCE)
  } catch (err) {
    // A locked keychain or a file without read permission may hold a login.
    if (!(err instanceof NothingStoredError)) throw err
  }
  // Claude Code keeps an API key in another item, which a login deletes. When it
  // cannot read that item, `claude auth status` says "not logged in".
  if (process.platform === "darwin" && !(await keychainItemAbsent(API_KEY_KEYCHAIN_ITEM))) {
    throw new Error("the keychain may hold an API key of Claude Code")
  }
  return undefined
}

const API_KEY_KEYCHAIN_ITEM = "Claude Code"
/** `security` exits with this when the item does not exist (errSecItemNotFound). */
const KEYCHAIN_ITEM_NOT_FOUND = 44

/** Only a clear "no such item" is an absence. Without `-w`: the secret is not asked for. */
function keychainItemAbsent(service: string): Promise<boolean> {
  return new Promise(done => {
    execFile("security", ["find-generic-password", "-s", service], { timeout: STATUS_TIMEOUT_MS }, err =>
      done(err?.code === KEYCHAIN_ITEM_NOT_FOUND),
    )
  })
}

/** With the same reduced environment as the login, so it describes the default
 *  login and not a session's own config dir or a token in the environment. */
function readAuthStatus() {
  return new Promise<ReturnType<typeof parseClaudeAuthStatus>>(done => {
    execFile(
      "claude",
      ["auth", "status", "--json"],
      { env: loginEnv(process.env), timeout: STATUS_TIMEOUT_MS, windowsHide: true },
      // Not logged in exits 1 with the same JSON.
      (_err, stdout) => done(parseClaudeAuthStatus(stdout)),
    )
  })
}

export const claudeCodeReauth = createClaudeCodeReauthAdapter()
