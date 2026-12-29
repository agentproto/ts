/**
 * Shared shape of the file/keychain-backed logins (Claude Code, Codex):
 * one JSON login document written by the vendor's own CLI. A source module
 * only says where that document is, how to read the expiry and identity out of
 * it, and which command logs in again; this builds the {@link ReauthAdapter}.
 *
 * Tokens are read only to fingerprint them and to read their expiry: nothing
 * returned from here carries one.
 */

import { createHash } from "node:crypto"
import {
  deriveAuthState,
  type HeadlessLoginPlan,
  type ParentAccountInfo,
  type ReauthAdapter,
  type ReauthLoginPlan,
  type ReauthTarget,
  type ReauthVerification,
} from "@agentproto/auth"

export interface LoginDocument {
  /** One-way digest input: changes whenever the login is replaced or refreshed. */
  secret: string
  /** Epoch ms. */
  expiresAtMs?: number
  /** Opaque account id from the document, when it carries one. */
  accountId?: string
  /** Human name of the account. Display only. */
  accountLabel?: string
  /** `expiresAtMs` is the end of the login itself, not of an access token its
   *  CLI renews. */
  expiryIsFinal?: boolean
  /** The document holds a refresh token. */
  hasRefreshToken: boolean
}

export type LoginDescription = Partial<Pick<LoginDocument, "accountId" | "accountLabel" | "expiresAtMs">> & {
  loggedIn: boolean
  /** How it is logged in, in the vendor CLI's own word (`api_key`, …). */
  method?: string
}

export interface LoginDocumentSource {
  source: string
  aliases?: readonly string[]
  displayName: string
  /** Parse the raw login document. Throws when it is not a usable login. */
  parse(raw: unknown): LoginDocument
  /** What the document does not say, asked to the vendor CLI. Also asked when
   *  there is no document: the CLI can hold another access, such as an API key.
   *  `undefined` ⇒ it could not be asked; `loggedIn: false` ⇒ it has no access it accepts. */
  describe?(): Promise<LoginDescription | undefined>
  /** The raw document, or undefined when nothing is stored. Throws when
   *  something is there but cannot be read: that is not an absence. `target` is the
   *  profile being inspected, for a source whose login location is per-profile. */
  read(target?: ReauthTarget): Promise<unknown | undefined>
  /** The vendor CLI invocation that logs in again, or manual instructions;
   *  a function when it depends on the profile or on the host having a browser. */
  login: ReauthLoginPlan | ((target: ReauthTarget, opts: { headless: boolean }) => ReauthLoginPlan)
  /** The same login without a terminal, when the vendor CLI has one. */
  headless?: (target: ReauthTarget) => HeadlessLoginPlan
  /** The account id the target pins, when it pins one: the login must be for it. */
  expectedAccountId?: (target: ReauthTarget) => string | undefined
  /** The CLI renews the access token itself (see `ParentAccountInfo.selfRefreshing`). */
  selfRefreshing?: boolean
  /** Said when the document carries no account identity to compare. */
  identityNote: string
}

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex").slice(0, 16)

/** `exp` (epoch seconds) of a JWT, in ms, without verifying it. */
export function jwtExpiryMs(jwt: unknown): number | undefined {
  const claims = jwtClaims(jwt)
  return typeof claims?.exp === "number" ? claims.exp * 1000 : undefined
}

export function jwtClaims(jwt: unknown): Record<string, unknown> | undefined {
  if (typeof jwt !== "string") return undefined
  const part = jwt.split(".")[1]
  if (!part) return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {}
}

export function parseJsonDocument(raw: unknown): unknown {
  if (typeof raw !== "string") return raw
  try {
    return JSON.parse(raw)
  } catch {
    // The parser's own message quotes the text around the error, here a token.
    throw new Error("not valid JSON")
  }
}

export function createLoginDocumentAdapter(spec: LoginDocumentSource, now: () => number = Date.now): ReauthAdapter {
  /** The last answer of `describe`, for the login it was about: it starts a program. */
  let described: { key: string; answer: ReturnType<NonNullable<LoginDocumentSource["describe"]>> } | undefined
  async function describe(key: string) {
    if (!spec.describe) return undefined
    if (described?.key !== key) described = { key, answer: spec.describe() }
    const mine = described
    const said = await mine.answer.catch(() => undefined)
    // Kept only when it settles something.
    if (!said?.loggedIn && described === mine) described = undefined
    return said
  }

  /** No login document: absent only if the vendor CLI, when there is one to ask, says so too. */
  async function inspectWithoutDocument(): Promise<ParentAccountInfo> {
    const none = `no ${spec.displayName} login is stored on this host`
    if (!spec.describe) return { loggedIn: false, note: none }
    const said = await describe("")
    // Not kept: nothing here tells when that access changes.
    if (described?.key === "") described = undefined
    if (said === undefined) {
      return { loggedIn: false, occupied: true, undetermined: true, note: `${none}, but its program did not say whether it has another access: check that it is installed and on the PATH of this process` }
    }
    if (!said.loggedIn) return { loggedIn: false, note: none }
    return { loggedIn: false, occupied: true, note: `its program has another access${said.method ? `: ${said.method}` : ""}` }
  }

  async function inspect(target?: ReauthTarget): Promise<ParentAccountInfo> {
    let raw: unknown
    try {
      raw = await spec.read(target)
    } catch (err) {
      return { loggedIn: false, occupied: true, undetermined: true, note: `${spec.displayName} login unreadable: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (raw === undefined) return inspectWithoutDocument()
    let doc: LoginDocument
    try {
      doc = spec.parse(raw)
    } catch (err) {
      return { loggedIn: false, occupied: true, note: `${spec.displayName} login is not usable: ${err instanceof Error ? err.message : String(err)}` }
    }
    const fingerprint = digest(doc.secret)
    const said = await describe(fingerprint)
    if (said?.loggedIn === false) return { loggedIn: false, occupied: true, note: `a ${spec.displayName} login is stored, but its program says it is not logged in` }
    if (said) doc = { ...doc, ...said, ...(said.expiresAtMs !== undefined ? { expiryIsFinal: true } : {}) }
    const selfRefreshing = spec.selfRefreshing === true && doc.hasRefreshToken && !doc.expiryIsFinal
    return {
      loggedIn: true,
      ...(doc.accountId !== undefined ? { id: doc.accountId } : {}),
      ...(doc.accountLabel !== undefined ? { label: doc.accountLabel } : {}),
      ...(doc.expiresAtMs !== undefined ? { expiresAtMs: doc.expiresAtMs } : {}),
      fingerprint,
      ...(selfRefreshing ? { selfRefreshing: true } : {}),
      ...(selfRefreshing
        ? { note: `${spec.displayName} renews this access token itself; log in again only if it fails` }
        : doc.expiresAtMs === undefined
          ? { note: "the login document carries no expiry" }
          : {}),
    }
  }

  return {
    source: spec.source,
    ...(spec.aliases ? { aliases: spec.aliases } : {}),
    displayName: spec.displayName,
    inspect,
    plan: (target, _before, opts) =>
      typeof spec.login === "function" ? spec.login(target, { headless: opts?.headless === true }) : spec.login,
    ...(spec.headless ? { headless: (target: ReauthTarget) => spec.headless!(target) } : {}),
    async verify(target, before): Promise<ReauthVerification> {
      const after = await inspect(target)
      const checked: string[] = []
      const notChecked: string[] = []
      const problems: string[] = []
      if (!after.loggedIn) {
        problems.push(`no usable ${spec.displayName} login is stored after the login${after.note ? ` (${after.note})` : ""}`)
      } else {
        checked.push(`a ${spec.displayName} login is stored`)
        if (before.occupied) {
          checked.push("it takes the place of something that was not a readable login")
        } else if (!before.loggedIn) {
          checked.push("a login now exists where none was stored before")
        } else if (before.fingerprint !== undefined && before.fingerprint === after.fingerprint) {
          problems.push("the stored login did not change: the login did not complete")
        } else {
          checked.push("the stored login was replaced")
        }
        if (!after.selfRefreshing && deriveAuthState(after.expiresAtMs, now()) === "expired") {
          problems.push("the stored login is already expired")
        } else if (after.expiresAtMs !== undefined) {
          checked.push(`the stored login expires ${new Date(after.expiresAtMs).toISOString()}`)
        } else {
          notChecked.push("expiry: the login document carries none")
        }
        if (before.id !== undefined && after.id !== undefined) {
          if (before.id === after.id) checked.push("the login is for the same account as before")
          else problems.push("the login is for a different account than the one stored before")
        } else {
          notChecked.push(`which account was meant: ${spec.identityNote}`)
        }
        const expected = spec.expectedAccountId?.(target)
        if (expected !== undefined) {
          if (after.id === expected) checked.push("the login is for the workspace this profile pins")
          else problems.push("the login is for a different workspace than the one this profile pins")
        }
      }
      notChecked.push("that the provider accepts the new login: it was not exercised against the provider")
      return {
        status: problems.length > 0 ? "failed" : "verified",
        checked,
        notChecked,
        problems,
        sideEffects: [],
        parent: after,
      }
    },
  }
}
