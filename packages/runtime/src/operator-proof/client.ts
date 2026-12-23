/**
 * The operator credential: a secret that proves a call comes from the
 * operator's own tools (the CLI, the MCP bridge the operator installed), not
 * from a session the daemon launched.
 *
 * It lives in `<AGENTPROTO_HOME|~/.agentproto>/operator-credential`, mode
 * 0600. The daemon creates it when it is missing and keeps only a hash of it
 * (`credential.ts`); a client reads the file at the moment of each call and
 * sends the value in {@link OPERATOR_CREDENTIAL_HEADER}.
 *
 * Rules this module holds:
 *   - the value is never logged, never put in a message, an environment
 *     variable or an argument list, and never written under a workspace;
 *   - a client never presents it from inside a session the daemon launched
 *     (`AGENTPROTO_SESSION_ID` in its environment, or a caller session id on
 *     the URL it dials);
 *   - an unreadable file means the call goes out without it, as anonymous.
 *
 * Limit: a process running as the same operating-system user and not
 * confined can read the file. The protection holds for confined sessions
 * (their `$HOME` is closed to them).
 *
 * This module is a runtime package subpath (`@agentproto/runtime/operator-credential`)
 * so the CLI can use it without the rest of the daemon.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"

export const OPERATOR_CREDENTIAL_HEADER = "x-agentproto-operator-credential"
export const OPERATOR_CREDENTIAL_FILE = "operator-credential"

/** The shape of a stored secret: what {@link generateOperatorCredential} makes. */
const SHAPE = /^[A-Za-z0-9_-]{32,128}$/

export function operatorCredentialPath(): string {
  return join(agentprotoHome(), OPERATOR_CREDENTIAL_FILE)
}

export function generateOperatorCredential(): string {
  return randomBytes(32).toString("base64url")
}

export type EnsureResult = "created" | "exists" | "error"

/** Create the file when it is missing (never overwrites). Tightens a file left wider than 0600. */
export function ensureOperatorCredentialFile(path: string = operatorCredentialPath()): EnsureResult {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    try {
      const fd = openSync(path, "wx", 0o600)
      try {
        writeFileSync(fd, `${generateOperatorCredential()}\n`)
      } finally {
        closeSync(fd)
      }
      return "created"
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
      return "exists"
    }
  } catch {
    return "error"
  }
}

/** Replace the secret with a new one (temp file in the same directory, then rename). The old value stops working. */
export function rotateOperatorCredentialFile(path: string = operatorCredentialPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${generateOperatorCredential()}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/** The stored secret, or undefined when the file is missing, unreadable or malformed. */
export function readOperatorCredential(path: string = operatorCredentialPath()): string | undefined {
  try {
    const value = readFileSync(path, "utf8").trim()
    return SHAPE.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Does this process run inside a session the daemon launched? */
export function insideDaemonSession(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const id = env.AGENTPROTO_SESSION_ID
  return id !== undefined && id.trim() !== ""
}

/** Does this URL name a caller session (`?callerSessionId=` or `/mcp/caller/<id>`)? */
export function urlNamesCallerSession(url: string | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    return u.searchParams.has("callerSessionId") || u.pathname.startsWith("/mcp/caller/")
  } catch {
    return false
  }
}

/**
 * The header to add to a call to the local daemon: the secret read now, or
 * nothing. Nothing from inside a daemon-launched session, for a URL that names
 * a caller session, or when the file cannot be read.
 */
export function operatorCredentialHeaders(
  opts: { env?: Readonly<Record<string, string | undefined>>; url?: string; path?: string } = {},
): Record<string, string> {
  if (insideDaemonSession(opts.env ?? process.env)) return {}
  if (urlNamesCallerSession(opts.url)) return {}
  const secret = readOperatorCredential(opts.path)
  return secret === undefined ? {} : { [OPERATOR_CREDENTIAL_HEADER]: secret }
}
