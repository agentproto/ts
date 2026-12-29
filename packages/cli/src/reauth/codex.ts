import { readFile } from "node:fs/promises"
import {
  codexAuthFilePath,
  parseCodexLoginDocument,
  resolveCodexHome,
  type LoginFailure,
  type LoginPrompt,
  type ReauthTarget,
} from "@agentproto/auth"
import { readRecipeLoginJson } from "@agentproto/secrets/provision/recipe"
import {
  asRecord,
  createLoginDocumentAdapter,
  jwtExpiryMs,
  parseJsonDocument,
  type LoginDocument,
} from "./login-document.js"

export function parseCodexLogin(raw: unknown): LoginDocument {
  const tokens = asRecord(asRecord(parseJsonDocument(raw)).tokens)
  if (typeof tokens.access_token !== "string" || tokens.access_token === "") throw new Error("no tokens.access_token")
  const expiresAtMs = jwtExpiryMs(tokens.access_token)
  // The same reading as the workspace-pin check at spawn, so both agree on which workspace this is.
  const accountId = parseCodexLoginDocument(typeof raw === "string" ? raw : JSON.stringify(raw))?.accountId
  return {
    secret: tokens.access_token,
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    hasRefreshToken: typeof tokens.refresh_token === "string" && tokens.refresh_token !== "",
  }
}

const DEVICE_LOGIN_ARGS = ["login", "--device-auth"]
/** Codex stops polling, and OpenAI drops the code, after 15 minutes. */
const DEVICE_CODE_LIFETIME_MS = 15 * 60_000

/** The profile's own login home, else the one the target names; undefined ⇒ Codex's default. */
function loginHome(target: ReauthTarget | undefined): string | undefined {
  const home = target?.profile ? target.profile.codexHome : target?.codexHome
  return home === undefined ? undefined : resolveCodexHome(home)
}

/** The link and code `codex login --device-auth` prints. Only an OpenAI address is ever relayed. */
export function readCodexDevicePrompt(output: string): LoginPrompt | undefined {
  const url = /https:\/\/(?:[a-z0-9-]+\.)*(?:openai|chatgpt)\.com\/[^\s"'<>]*(?=\s)/.exec(output)
  if (!url) return undefined
  const code = /^\s*([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\s*$/m.exec(output.slice(url.index + url[0].length))
  if (!code) return undefined
  return {
    url: url[0],
    userCode: code[1]!,
    instructions:
      "Open the link on any device, sign in to ChatGPT, choose the workspace to use and enter the code. " +
      "If the page says device codes are turned off, turn them on in the ChatGPT security settings " +
      "(for a business workspace, an administrator does it in the workspace settings), then start again.",
  }
}

export function readCodexLoginFailure(output: string): LoginFailure | undefined {
  if (/device code login is not enabled/i.test(output)) {
    return {
      code: "device_code_disabled",
      message:
        "OpenAI refused the device code: device code login is not enabled for this account or server. " +
        "Turn it on in the ChatGPT security settings (for a business workspace, an administrator does it in the " +
        "workspace settings), or run `codex login` on a machine with a browser.",
    }
  }
  if (/timed out after \d+ minutes/i.test(output)) {
    return { code: "expired", message: "The code was not approved within 15 minutes. Start again to get a new one." }
  }
  if (/error sending request|dns error|connection (?:refused|reset)|network is unreachable/i.test(output)) {
    return { code: "network", message: "Codex could not reach OpenAI (auth.openai.com). Check this machine's network access." }
  }
  return undefined
}

/** Codex's login (`<codex home>/auth.json`, written by `codex login`; the home
 *  is `~/.codex` unless the profile carries its own `codexHome`). */
export function createCodexReauthAdapter(read: (target?: ReauthTarget) => Promise<unknown | undefined> = readLogin) {
  return createLoginDocumentAdapter({
    source: "codex",
    aliases: ["openai"],
    displayName: "Codex",
    parse: parseCodexLogin,
    read,
    login: (target, { headless }) => {
      const dir = loginHome(target)
      const where = dir === undefined ? "" : ` in ${dir}`
      const who = dir === undefined ? "the ChatGPT account to use" : "the ChatGPT account, and workspace, of this profile"
      return {
        kind: "command",
        command: "codex",
        args: headless ? DEVICE_LOGIN_ARGS : ["login"],
        ...(dir === undefined ? {} : { env: { CODEX_HOME: dir }, ensureDir: dir }),
        description: headless
          ? `codex login --device-auth${where} (prints a link and a code: open the link on any device and sign in with ${who})`
          : `codex login${where} (opens a browser; sign in with ${who})`,
      }
    },
    headless: target => {
      const dir = loginHome(target)
      return {
        command: "codex",
        args: DEVICE_LOGIN_ARGS,
        ...(dir === undefined ? {} : { env: { CODEX_HOME: dir }, ensureDir: dir }),
        description: "codex login --device-auth",
        lifetimeMs: DEVICE_CODE_LIFETIME_MS,
        readPrompt: readCodexDevicePrompt,
        readFailure: readCodexLoginFailure,
      }
    },
    expectedAccountId: target =>
      target.profile?.subaccount?.kind === "workspace" ? target.profile.subaccount.id : undefined,
    selfRefreshing: true,
    identityNote: "the Codex login document carries no account id",
  })
}

async function readLogin(target?: ReauthTarget): Promise<unknown | undefined> {
  // Without a home of its own, codex itself follows `CODEX_HOME`: read where it writes.
  const home = loginHome(target) ?? (process.env.CODEX_HOME ? resolveCodexHome(undefined) : undefined)
  if (home !== undefined) {
    try {
      return await readFile(codexAuthFilePath(home), "utf8")
    } catch {
      return undefined
    }
  }
  try {
    return await readRecipeLoginJson("codex", "oauth-subscription")
  } catch {
    return undefined
  }
}

export const codexReauth = createCodexReauthAdapter()
