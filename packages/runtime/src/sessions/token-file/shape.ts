/**
 * The session token FILE: how a process the daemon launched for a session
 * gets the credential it needs to prove which session it runs in.
 *
 * The raw token never goes in an environment variable (an agent running `env`
 * would put it in its transcript). The child gets only the PATH of an
 * owner-only file, in {@link SESSION_TOKEN_FILE_ENV}. The file holds the token,
 * the session it was minted for and the port of the daemon that minted it, so
 * a client can refuse to send it anywhere else.
 *
 * No imports on purpose: the CLI client bundles this file.
 */

/** Env var naming the token file. Assigned last with the identity variables. */
export const SESSION_TOKEN_FILE_ENV = "AGENTPROTO_SESSION_TOKEN_FILE"

/** File name prefix inside the session's isolated config dir. A restart reuses that dir for a new id,
 *  so each session has its own file and one start's failure never takes another session's file. */
export const SESSION_TOKEN_FILE_PREFIX = "session-token-"

export function sessionTokenFileName(sessionId: string): string {
  return `${SESSION_TOKEN_FILE_PREFIX}${encodeURIComponent(sessionId)}`
}

/** Same shape as a minted token (`credentials.ts`): prefix and 43 base64url characters. */
export const SESSION_TOKEN_SHAPE = /^apst_[A-Za-z0-9_-]{43}$/

export interface SessionTokenFileContent {
  token: string
  sessionId: string
  /** Port of the daemon that minted the token. */
  port: number
}

export function serializeSessionTokenFile(content: SessionTokenFileContent): string {
  return `${JSON.stringify({ version: 1, ...content })}\n`
}

/** The content of a token file, or undefined when it is malformed. Never throws. */
export function parseSessionTokenFile(raw: string): SessionTokenFileContent | undefined {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (typeof v.token !== "string" || !SESSION_TOKEN_SHAPE.test(v.token)) return undefined
    if (typeof v.sessionId !== "string" || v.sessionId === "") return undefined
    if (typeof v.port !== "number" || !Number.isInteger(v.port) || v.port < 1 || v.port > 65535) return undefined
    return { token: v.token, sessionId: v.sessionId, port: v.port }
  } catch {
    return undefined
  }
}
