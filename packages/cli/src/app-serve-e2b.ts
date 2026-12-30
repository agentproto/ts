/**
 * How an `agentproto app serve` running inside an E2B sandbox is reached from
 * outside it. E2B publishes each port as `https://<port>-<sandboxId>.e2b.app/`,
 * loopback binds included unless the box turns that off. On a loopback bind,
 * the default here, the page therefore loads from outside but the bridge
 * refuses the public `Host` (see `app-serve-origin.ts`). The default stays:
 * this only tells the operator what to run.
 */

import { readFileSync } from "node:fs"

import { ACCESS_TOKEN_ENV, isLoopbackHost, type ResolvedAccessToken } from "./app-serve-auth.js"

/** Written by E2B in every sandbox; processes do not all inherit the env var. */
const SANDBOX_ID_FILE = "/run/e2b/.E2B_SANDBOX_ID"

/** The id of the E2B sandbox this process runs in, `undefined` outside one. */
export function e2bSandboxId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let id = env.E2B_SANDBOX_ID?.trim()
  if (!id) {
    try {
      id = readFileSync(SANDBOX_ID_FILE, "utf8").trim()
    } catch {
      return undefined
    }
  }
  return /^[a-z0-9]+$/i.test(id) ? id : undefined
}

/** Quoted for a POSIX shell, only when it needs to be. */
function shellArg(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value
  const quote = "'"
  return quote + value.split(quote).join(`${quote}\\${quote}${quote}`) + quote
}

/** Compared as the bridge compares them: `https://host/` is `https://host`. */
function originOf(value: string): string | undefined {
  return URL.canParse(value) ? new URL(value).origin : undefined
}

export interface E2bHintInput {
  port: number
  listenHost: string
  access: ResolvedAccessToken
  /** `--access-token-file`, when given. */
  tokenFile?: string
  /** Where a token is generated when nothing else provides one. */
  defaultTokenFile: string
  /** `--allow-origin` values. */
  allowOrigins?: readonly string[]
  /** Arguments that select what is served (`<appDir>`, `--app <id>`, …). */
  serveArgs: readonly string[]
  env?: NodeJS.ProcessEnv
}

/** The stderr lines for a server that just started, `undefined` outside E2B. */
export function e2bHint(input: E2bHintInput): string | undefined {
  const env = input.env ?? process.env
  const id = e2bSandboxId(env)
  if (!id) return undefined
  const url = `https://${input.port}-${id}.e2b.app/`
  const prefix = "agentproto app serve: E2B sandbox:"

  if (isLoopbackHost(input.listenHost)) {
    // A declared origin lets the public address through, with no token gate.
    if (input.allowOrigins?.some(value => originOf(value) === originOf(url))) {
      return `${prefix} ${url} can call tools on this server without any token (--allow-origin).\n`
    }
    const args = [...input.serveArgs, "--host", "0.0.0.0", "--port", String(input.port)]
    const token =
      input.tokenFile ?? (env[ACCESS_TOKEN_ENV]?.trim() ? `$${ACCESS_TOKEN_ENV}` : input.defaultTokenFile)
    return (
      `${prefix} at ${url}, tool calls and uploads are refused while this server listens on ${input.listenHost} only ` +
      `(the page loads, unless the box does not forward loopback ports). To use it there, stop this one and run:\n` +
      `  agentproto app serve ${args.map(shellArg).join(" ")}\n` +
      `Tool calls and uploads then need an access token (${token}): open ${url}?t=<token> once.\n`
    )
  }
  if (input.access.source === "none") return `${prefix} public address: ${url}\n`
  const token = input.access.source === "env" ? `$${ACCESS_TOKEN_ENV}` : input.access.file
  return `${prefix} open ${url}?t=<token> once; the token is in ${token}.\n`
}
