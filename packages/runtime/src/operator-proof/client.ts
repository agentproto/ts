/**
 * The operator credential: a secret that proves a call comes from the
 * operator's own tools (the CLI, the MCP bridge the operator installed), not
 * from a session the daemon launched.
 *
 * It lives in `<AGENTPROTO_HOME|~/.agentproto>/operator-credential`, mode
 * 0600. The daemon creates it when it is missing and keeps only a hash of it
 * (`credential.ts`); a client reads the file at the moment of each call and
 * sends, in {@link OPERATOR_CREDENTIAL_HEADER}, a proof bound to that one
 * request (`proof.ts`), never the value itself.
 *
 * Rules this module holds:
 *   - the value is never logged, never sent (only a per-request proof is),
 *     never put in an environment variable or an argument list, and never
 *     written under a workspace;
 *   - a client never presents it from inside a session the daemon launched
 *     (`AGENTPROTO_SESSION_ID` in its environment, or a caller session id on
 *     the URL it dials);
 *   - a process the daemon started never presents it either: the daemon puts
 *     its own pid in {@link DAEMON_PID_ENV}, which every child inherits;
 *   - an unreadable file means the call goes out without it, as anonymous.
 *
 * Limit: a process running as the same operating-system user and not
 * confined can read the file, and a command can clear its environment, both
 * variables included. The protection holds for confined sessions (their
 * `$HOME` is closed to them).
 *
 * This module is a runtime package subpath (`@agentproto/runtime/operator-credential`)
 * so the CLI can use it without the rest of the daemon.
 */

import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { EMPTY_BODY_SHA256, keyOfSecret, sha256Hex, signOperatorProof } from "./proof.js"

export const OPERATOR_CREDENTIAL_HEADER = "x-agentproto-operator-credential"
export const OPERATOR_CREDENTIAL_FILE = "operator-credential"
/** The daemon's pid, set in its own environment so that everything it starts carries it. */
export const DAEMON_PID_ENV = "AGENTPROTO_DAEMON_PID"

/** The shape of a stored secret: what {@link generateOperatorCredential} makes. */
const SHAPE = /^[A-Za-z0-9_-]{32,128}$/

export function operatorCredentialPath(): string {
  return join(agentprotoHome(), OPERATOR_CREDENTIAL_FILE)
}

export function generateOperatorCredential(): string {
  return randomBytes(32).toString("base64url")
}

export type EnsureResult = "created" | "replaced" | "exists" | "error"

/** Write a fresh secret into a new temp file (`wx`, 0600) next to `path`; returns the temp path. */
function writeTemp(path: string): string {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  const fd = openSync(tmp, "wx", 0o600)
  try {
    writeFileSync(fd, `${generateOperatorCredential()}\n`)
  } finally {
    closeSync(fd)
  }
  return tmp
}

/**
 * Make sure a valid secret file exists. A missing file is created without
 * overwriting anything (temp file, then a hard link that fails when the file
 * appeared meanwhile); an empty or malformed file is replaced. The value is
 * never logged. Tightens a file left wider than 0600.
 */
export function ensureOperatorCredentialFile(path: string = operatorCredentialPath()): EnsureResult {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = writeTemp(path)
    try {
      try {
        linkSync(tmp, path)
        return "created"
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      }
      if (operatorCredentialState(path) === "malformed") {
        renameSync(tmp, path)
        console.error("[operator-credential] the file was empty or malformed and has been replaced")
        return "replaced"
      }
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600)
      return "exists"
    } finally {
      try {
        unlinkSync(tmp)
      } catch {
        /* already renamed */
      }
    }
  } catch {
    return "error"
  }
}

/** Replace the secret with a new one (temp file opened `wx`, then rename). The old value stops working. */
export function rotateOperatorCredentialFile(path: string = operatorCredentialPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  renameSync(writeTemp(path), path)
}

export type CredentialState = "missing" | "valid" | "malformed"

/** Whether the file exists and holds a well-formed secret. Never returns the value. */
export function operatorCredentialState(path: string = operatorCredentialPath()): CredentialState {
  try {
    statSync(path)
  } catch {
    return "missing"
  }
  return readOperatorCredential(path) === undefined ? "malformed" : "valid"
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

/** Was this process started by a daemon? The daemon itself is not: the pid is its own. */
export function startedByDaemon(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const pid = env[DAEMON_PID_ENV]
  return pid !== undefined && pid !== "" && pid !== String(process.pid)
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
 * The header for ONE call to the local daemon: a proof bound to this request
 * (never the secret), or nothing. Nothing from inside a daemon-launched
 * session, for a URL that names a caller session, for a host that is not
 * loopback, for a body that cannot be hashed, or when the file cannot be read.
 */
export function operatorCredentialHeaders(opts: {
  url: string
  method?: string
  body?: string | Uint8Array | undefined
  env?: Readonly<Record<string, string | undefined>>
  path?: string
  nowMs?: number
  /** Marks a call relayed from a paired device (`paired:<short code>`); part of what is signed. */
  origin?: string
}): Record<string, string> {
  if (insideDaemonSession(opts.env ?? process.env)) return {}
  if (startedByDaemon(opts.env ?? process.env)) return {}
  if (urlNamesCallerSession(opts.url)) return {}
  let u: URL
  try {
    u = new URL(opts.url)
  } catch {
    return {}
  }
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return {}
  if (opts.body !== undefined && typeof opts.body !== "string" && !(opts.body instanceof Uint8Array)) return {}
  const secret = readOperatorCredential(opts.path)
  if (secret === undefined) return {}
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80
  const proof = signOperatorProof(
    keyOfSecret(secret),
    {
      method: opts.method ?? "GET",
      host,
      port,
      target: u.pathname + u.search,
      bodySha256: opts.body === undefined ? EMPTY_BODY_SHA256 : sha256Hex(opts.body),
    },
    opts.nowMs,
    opts.origin,
  )
  return { [OPERATOR_CREDENTIAL_HEADER]: proof }
}

export { PROXY_FORWARDING_HEADERS } from "./loopback.js"
export { checkOperatorProof, keyOfSecret, ORIGIN_SHAPE, sha256Hex, verifyOperatorProof } from "./proof.js"
export { sessionTokenHeaders } from "./session-token-client.js"
