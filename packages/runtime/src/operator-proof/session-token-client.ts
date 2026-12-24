/**
 * The session token header for ONE call from a process a session launched:
 * the other half of `sessions/token-file`. The raw token is read from the file
 * named by `AGENTPROTO_SESSION_TOKEN_FILE` at the moment of the call, and
 * sent only to the daemon that minted it, on behalf of the session it was
 * minted for. Anything else sends nothing and the call goes out as before.
 * Never an error and never a log: an unreadable or malformed file is silent.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs"

import { SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { parseSessionTokenFile, SESSION_TOKEN_FILE_ENV } from "../sessions/token-file/shape.js"

const CALLER_HEADER = "x-agentproto-caller-session-id"

/** Sessions the URL names as the caller (`?callerSessionId=`, `/mcp/caller/<id>`). */
function urlClaims(u: URL): string[] {
  const out = u.searchParams.getAll("callerSessionId")
  const m = /^\/mcp\/caller\/([^/]+)/.exec(u.pathname)
  if (m?.[1]) {
    try {
      out.push(decodeURIComponent(m[1]))
    } catch {
      out.push(m[1])
    }
  }
  return out
}

/** The shapes `fetch` accepts for headers (written out: this package has no DOM types). */
export type CallHeaders = Record<string, string> | ReadonlyArray<ReadonlyArray<string>> | { get(name: string): string | null }

function headerClaims(headers: CallHeaders | undefined): string[] {
  if (!headers) return []
  const out: string[] = []
  if (!Array.isArray(headers) && typeof (headers as { get?: unknown }).get === "function") {
    const v = (headers as { get(name: string): string | null }).get(CALLER_HEADER)
    if (v !== null) out.push(v)
  } else if (Array.isArray(headers)) {
    for (const e of headers) if (e[0]?.toLowerCase() === CALLER_HEADER && e[1] !== undefined) out.push(e[1])
  } else {
    for (const [k, v] of Object.entries(headers as Record<string, string>)) if (k.toLowerCase() === CALLER_HEADER) out.push(String(v))
  }
  return out
}

function readFileOnce(path: string): string | undefined {
  let fd: number | undefined
  try {
    // No link followed; a regular file only, and a small one.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > 4096) return undefined
    return readFileSync(fd, "utf8")
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function sessionTokenHeaders(opts: {
  url: string
  /** Headers of the call: a caller-session claim in them must name the same session. */
  headers?: CallHeaders | undefined
  env?: Readonly<Record<string, string | undefined>>
}): Record<string, string> {
  const env = opts.env ?? process.env
  const path = env[SESSION_TOKEN_FILE_ENV]
  const self = env.AGENTPROTO_SESSION_ID?.trim()
  if (!path || !self) return {}
  let u: URL
  try {
    u = new URL(opts.url)
  } catch {
    return {}
  }
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return {}
  const raw = readFileOnce(path)
  const content = raw === undefined ? undefined : parseSessionTokenFile(raw)
  if (content === undefined || content.sessionId !== self) return {}
  const port = u.port ? Number(u.port) : u.protocol === "https:" || u.protocol === "wss:" ? 443 : 80
  if (port !== content.port) return {}
  for (const claim of [...urlClaims(u), ...headerClaims(opts.headers)]) {
    if (claim !== content.sessionId) return {}
  }
  return { [SESSION_TOKEN_HEADER]: content.token }
}
