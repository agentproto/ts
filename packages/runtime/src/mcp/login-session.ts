/**
 * Connect an imported MCP server that uses OAuth without a terminal.
 *
 * `loginMcpOAuth` is what `agentproto mcp login` runs; this module runs the
 * same flow for the daemon and splits it in two calls so a person on any
 * device can finish it:
 *
 *   start    → opens the loopback listener, returns the authorization URL and a
 *              `loginId` (unrelated to the OAuth `state`);
 *   complete → waits for the loopback redirect, or takes the URL the person
 *              pasted when their browser is not on this machine.
 *
 * A session is time-limited (it ends by itself), single-use (it settles once;
 * a second paste or a replayed URL is refused), cancellable, and independent of
 * any other session: one live session per import, each with its own listener,
 * PKCE verifier and `state`. The authorization code, `state` and tokens are
 * never logged and never returned: the only secret-looking thing a caller gets
 * is the authorization URL itself, which has to be opened by the person.
 */

import { randomBytes } from "node:crypto"
import {
  assertAuthorizationParams,
  fromCredentialDeps,
  isValidClientMetadataUrl,
  loginMcpOAuth,
  type McpOAuthLoginOptions,
  type McpOAuthSecretIO,
} from "./oauth.js"
import {
  loadImportedMcps,
  saveImportedMcps,
  urlHoldsSecret,
  withImportsLock,
  type ImportedMcpEntry,
  type ImportedMcpsConfig,
} from "./imports.js"

export const DEFAULT_LOGIN_SESSION_TTL_MS = 10 * 60_000
export const MIN_LOGIN_SESSION_TTL_MS = 10_000
export const MAX_LOGIN_SESSION_TTL_MS = 30 * 60_000
/** Live sessions at once, all imports together. */
export const MAX_LOGIN_SESSIONS = 8
/** A finished session stays readable this long, then is forgotten. */
const FINISHED_RETENTION_MS = 5 * 60_000
/** Longest a `complete` call waits for the outcome. */
export const MAX_COMPLETE_WAIT_MS = 120_000
export const DEFAULT_COMPLETE_WAIT_MS = 20_000
/** A pasted callback URL longer than this is not one. */
const MAX_PASTE_LENGTH = 8_192
const ALIAS_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type McpLoginStatus = "pending" | "connected" | "denied" | "failed" | "expired" | "cancelled"

export type McpLoginErrorCode =
  | "invalid_input"
  | "unknown_import"
  | "not_remote"
  | "no_secret_store"
  | "unknown_login"
  | "login_in_progress"
  | "too_many_logins"
  | "already_finished"
  | "callback_already_submitted"
  | "start_failed"

export class McpLoginError extends Error {
  constructor(
    readonly code: McpLoginErrorCode,
    message: string,
    readonly loginId?: string
  ) {
    super(message)
    this.name = "McpLoginError"
  }
}

/** What a caller sees of a session. Never carries a code, a state or a token. */
export interface McpLoginView {
  loginId: string
  alias: string
  status: McpLoginStatus
  expiresAt: string
  /** Set once connected: names of the tools the server now lists. */
  tools?: string[]
  grantedScope?: string
  /** Why it did not connect, or a caution when it did. */
  message?: string
}

export interface McpLoginStarted extends McpLoginView {
  /** The page the person opens to approve. Contains the OAuth `state`: treat it as theirs alone. */
  authorizationUrl: string
  /** What to tell the person. */
  instruction: string
}

/** The part of the proxy registry a finished login needs. */
export interface McpLoginProxy {
  invalidate(importIdOrAlias: string): Promise<void>
  listTools(alias: string): Promise<{ ok: true; tools: Array<{ name: string }> } | { ok: false; error: string }>
}

export interface McpLoginClientInput {
  clientId?: string
  clientSecret?: string
  clientMetadataUrl?: string
}

export interface McpLoginStartInput {
  alias: string
  scope?: string
  ttlMs?: number
  /** When set, create/import this remote MCP before starting the login (operator-only HTTP route). */
  url?: string
  /** Tool allow-list stored on the created or updated import. */
  allowTools?: string[]
  /** Extra OAuth authorization-request parameters stored on the created or updated import. */
  authorizationParams?: Record<string, string>
  /** Own OAuth client to use for this login (and to store for reuse). */
  client?: McpLoginClientInput
}

export interface McpLoginSessionsDeps {
  load?: () => Promise<ImportedMcpsConfig>
  save?: (config: ImportedMcpsConfig) => Promise<void>
  /** Persist `auth` on an import under the imports lock; returns when saved. */
  markOAuth?: (importId: string, scope: string | undefined) => Promise<void>
  io?: () => McpOAuthSecretIO | undefined
  login?: typeof loginMcpOAuth
  now?: () => number
  ttlMs?: number
  /** Preferred loopback port for the listener (default: the registered one). */
  callbackPort?: number
}

interface Session {
  id: string
  importId: string
  alias: string
  scope: string | undefined
  expiresAt: number
  status: McpLoginStatus
  authorizationUrl: string
  pasted: boolean
  abort: AbortController
  cancelReason: "cancelled" | "expired" | undefined
  manual: { promise: Promise<string>; resolve: (raw: string) => void }
  done: Promise<void>
  tools?: string[]
  grantedScope?: string
  message?: string
  timers: ReturnType<typeof setTimeout>[]
}

const TERMINAL: ReadonlySet<McpLoginStatus> = new Set(["connected", "denied", "failed", "expired", "cancelled"])

function clampTtl(ms: number | undefined, fallback: number): number {
  const v = ms ?? fallback
  return Math.min(MAX_LOGIN_SESSION_TTL_MS, Math.max(MIN_LOGIN_SESSION_TTL_MS, v))
}

/** A bounded, single-line reason for a view; never the pasted URL. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, " ").slice(0, 300)
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}

function validateClient(client: McpLoginClientInput | undefined): McpLoginClientInput | undefined {
  if (client === undefined) return undefined
  if (!client || typeof client !== "object" || Array.isArray(client)) {
    throw new McpLoginError("invalid_input", "client must be an object")
  }
  const out: McpLoginClientInput = {}
  if (client.clientId !== undefined) {
    if (typeof client.clientId !== "string" || client.clientId.trim() === "") {
      throw new McpLoginError("invalid_input", "client.clientId must be a non-empty string")
    }
    out.clientId = client.clientId.trim()
  }
  if (client.clientSecret !== undefined) {
    if (typeof client.clientSecret !== "string" || client.clientSecret === "") {
      throw new McpLoginError("invalid_input", "client.clientSecret must be a non-empty string")
    }
    out.clientSecret = client.clientSecret
  }
  if (client.clientMetadataUrl !== undefined) {
    if (typeof client.clientMetadataUrl !== "string" || client.clientMetadataUrl.trim() === "") {
      throw new McpLoginError("invalid_input", "client.clientMetadataUrl must be a non-empty string")
    }
    out.clientMetadataUrl = client.clientMetadataUrl.trim()
    if (!isValidClientMetadataUrl(out.clientMetadataUrl)) {
      throw new McpLoginError("invalid_input", "client.clientMetadataUrl must be an HTTPS URL with a non-root path")
    }
  }
  if (out.clientId && out.clientMetadataUrl) {
    throw new McpLoginError("invalid_input", "pass either client.clientId or client.clientMetadataUrl, not both")
  }
  if (out.clientSecret && !out.clientId) {
    throw new McpLoginError("invalid_input", "client.clientSecret needs client.clientId")
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function validateAuthorizationParams(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpLoginError("invalid_input", "authorizationParams must be an object of string values")
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new McpLoginError("invalid_input", `authorizationParams.${k} must be a string`)
    }
    out[k] = v
  }
  if (Object.keys(out).length === 0) return undefined
  try {
    assertAuthorizationParams(out)
  } catch (err) {
    throw new McpLoginError("invalid_input", err instanceof Error ? err.message : "invalid authorizationParams")
  }
  return out
}

function validateAllowTools(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || v.trim() === "")) {
    throw new McpLoginError("invalid_input", "allowTools must be an array of non-empty strings")
  }
  return value.map(v => v.trim())
}

function validateAlias(alias: string): void {
  if (!ALIAS_SLUG.test(alias)) {
    throw new McpLoginError("invalid_input", "alias may contain only letters, numbers, '.', '_' or '-', and must start with a letter or number")
  }
}

/** Key-order-insensitive deep equality; also drops the empty `scope` that `normalize()` removes. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined && !(k === "scope" && obj[k] === ""))
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`
}

const sameValue = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b)

interface LoginFieldChange {
  allowTools: boolean
  scope: boolean
  authorizationParams: boolean
  authAdded: boolean
}

/** Undo only the fields this `start` changed, preserving concurrent edits to the same entry or field. */
function revertLoginFields(
  current: ImportedMcpEntry,
  before: ImportedMcpEntry,
  attempted: ImportedMcpEntry,
  changed: LoginFieldChange
): ImportedMcpEntry {
  const out: ImportedMcpEntry = { ...current }
  if (changed.allowTools && sameValue(current.allowTools, attempted.allowTools)) {
    if (before.allowTools === undefined) delete out.allowTools
    else out.allowTools = before.allowTools
  }
  if (changed.authAdded) {
    // This start created `auth`; only remove it if nobody else changed it since.
    if (sameValue(current.auth, attempted.auth)) delete out.auth
  } else if (changed.scope || changed.authorizationParams) {
    if (out.auth?.type === "oauth") {
      const auth = { ...out.auth }
      let touched = false
      if (changed.scope && sameValue(current.auth?.scope, attempted.auth?.scope)) {
        if (before.auth?.type === "oauth" && before.auth.scope !== undefined) auth.scope = before.auth.scope
        else delete auth.scope
        touched = true
      }
      if (
        changed.authorizationParams &&
        sameValue(current.auth?.authorizationParams, attempted.auth?.authorizationParams)
      ) {
        if (before.auth?.type === "oauth" && before.auth.authorizationParams !== undefined) {
          auth.authorizationParams = before.auth.authorizationParams
        } else delete auth.authorizationParams
        touched = true
      }
      if (touched) out.auth = auth
    }
  }
  return out
}

export class McpLoginSessions {
  private readonly sessions = new Map<string, Session>()
  private readonly now: () => number
  /** Serialize load-modify-save when deps inject their own store. */
  private importsLock: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: McpLoginSessionsDeps = {}) {
    this.now = deps.now ?? Date.now
  }

  async start(
    input: McpLoginStartInput,
    ctx: { proxy?: McpLoginProxy } = {}
  ): Promise<McpLoginStarted> {
    const key = typeof input.alias === "string" ? input.alias.trim() : ""
    if (!key) throw new McpLoginError("invalid_input", "alias is required")
    if (input.scope !== undefined && (typeof input.scope !== "string" || input.scope.length > 1000)) {
      throw new McpLoginError("invalid_input", "scope must be a string of at most 1000 characters")
    }
    const urlInput = input.url === undefined ? undefined : String(input.url).trim()
    if (urlInput !== undefined && urlInput === "") {
      throw new McpLoginError("invalid_input", "url must be a non-empty string")
    }
    if (urlInput !== undefined && !isHttpsUrl(urlInput)) {
      throw new McpLoginError("invalid_input", "url must use https")
    }
    if (urlInput !== undefined) {
      validateAlias(key)
      try {
        const u = new URL(urlInput)
        if (urlHoldsSecret(u)) {
          throw new McpLoginError("invalid_input", "url must not contain embedded credentials or secret query parameters")
        }
      } catch (e) {
        if (e instanceof McpLoginError) throw e
        throw new McpLoginError("invalid_input", "url is not a valid URL")
      }
    }
    const client = validateClient(input.client)
    const authorizationParams = validateAuthorizationParams(input.authorizationParams)
    const allowTools = validateAllowTools(input.allowTools)
    this.sweep()

    const load = this.deps.load ?? loadImportedMcps
    const save = this.deps.save ?? (async (config: ImportedMcpsConfig) => { await saveImportedMcps(config) })
    let entry: ImportedMcpEntry | undefined
    let createdEntry = false
    let previousEntry: ImportedMcpEntry | undefined
    let changedFields: LoginFieldChange | undefined

    const willMutate = Boolean(urlInput || allowTools || authorizationParams || input.scope !== undefined)
    // Input/lookup errors outrank the infrastructure 503; the secret store is checked before any write.
    const mutate = async (): Promise<McpOAuthSecretIO> => {
      const config = await load()
      entry = config.imports.find(e => e.alias === key || e.id === key)
      const sameAlias = config.imports.find(e => e.alias === key)
      if (sameAlias && (!entry || sameAlias.id !== entry.id)) {
        throw new McpLoginError("invalid_input", `an imported MCP named "${key}" already exists`)
      }
      if (entry && (!entry.snapshot.url || (entry.snapshot.type !== "http" && entry.snapshot.type !== "sse"))) {
        throw new McpLoginError("not_remote", `import "${entry.alias}" is not a remote (http/sse) MCP: OAuth does not apply`)
      }
      if (urlInput && entry && entry.snapshot.url && entry.snapshot.url !== urlInput) {
        throw new McpLoginError("invalid_input", `import "${entry.alias}" already exists with a different URL`)
      }
      if (!entry && !urlInput) {
        throw new McpLoginError(
          "unknown_import",
          `no imported MCP "${key}": import it first (mcp_import), then connect it`
        )
      }

      let nextEntry: ImportedMcpEntry
      if (!entry) {
        const id = `manual:${randomBytes(12).toString("hex")}:${key}`
        const snapshot = { id, source: "workspace" as const, scope: "manual", name: key, type: "http" as const, url: urlInput! }
        nextEntry = {
          id,
          alias: key,
          addedAt: new Date(this.now()).toISOString(),
          snapshot,
          origin: { kind: "manual" as const, scope: "manual", name: key },
          resolve: "snapshot" as const,
          ...(allowTools ? { allowTools } : {}),
          ...(input.scope !== undefined || authorizationParams
            ? { auth: { type: "oauth" as const, ...(input.scope !== undefined ? { scope: input.scope } : {}), ...(authorizationParams ? { authorizationParams } : {}) } }
            : {}),
        }
        createdEntry = true
      } else {
        nextEntry = {
          ...entry,
          ...(allowTools ? { allowTools } : {}),
          ...(willMutate && (input.scope !== undefined || authorizationParams)
            ? {
                auth: {
                  type: "oauth",
                  ...(input.scope !== undefined
                    ? { scope: input.scope }
                    : entry.auth?.type === "oauth" && entry.auth.scope
                      ? { scope: entry.auth.scope }
                      : {}),
                  ...(authorizationParams
                    ? { authorizationParams }
                    : entry.auth?.type === "oauth" && entry.auth.authorizationParams
                      ? { authorizationParams: entry.auth.authorizationParams }
                      : {}),
                },
              }
            : {}),
        }
        if (!sameValue(nextEntry, entry)) {
          previousEntry = entry
          changedFields = {
            allowTools: allowTools !== undefined && !sameValue(entry.allowTools, nextEntry.allowTools),
            authAdded: entry.auth === undefined && nextEntry.auth !== undefined,
            scope: input.scope !== undefined && entry.auth?.scope !== nextEntry.auth?.scope,
            authorizationParams:
              authorizationParams !== undefined &&
              !sameValue(entry.auth?.authorizationParams, nextEntry.auth?.authorizationParams),
          }
        }
      }

      const resolved = createdEntry ? nextEntry : (previousEntry ? nextEntry : entry!)
      const live = [...this.sessions.values()].filter(s => !TERMINAL.has(s.status))
      const same = live.find(s => s.importId === resolved.id)
      if (same) {
        throw new McpLoginError(
          "login_in_progress",
          `a connection for "${resolved.alias}" is already in progress: finish it or cancel it first`,
          same.id
        )
      }
      if (live.length >= MAX_LOGIN_SESSIONS) {
        throw new McpLoginError("too_many_logins", "too many connections in progress: finish or cancel one first")
      }
      const io = (this.deps.io ?? fromCredentialDeps)()
      if (!io) throw new McpLoginError("no_secret_store", "the daemon has no keychain secret store configured for OAuth")

      if (createdEntry) {
        await save({ ...config, imports: [...config.imports, nextEntry] })
        entry = nextEntry
      } else if (previousEntry) {
        await save({ ...config, imports: config.imports.map(e => (e.id === previousEntry!.id ? nextEntry : e)) })
        entry = nextEntry
      } else {
        entry = entry!
      }
      return io
    }

    const io =
      this.deps.save || this.deps.load
        ? await (async () => {
            const run = this.importsLock.then(mutate)
            this.importsLock = run.catch(() => undefined)
            return run
          })()
        : await withImportsLock(mutate)

    if (!entry) {
      throw new McpLoginError("unknown_import", `no imported MCP "${key}": import it first (mcp_import), then connect it`)
    }
    const currentEntry: ImportedMcpEntry = entry
    const url = currentEntry.snapshot.url
    if (!url || (entry.snapshot.type !== "http" && entry.snapshot.type !== "sse")) {
      throw new McpLoginError("not_remote", `import "${entry.alias}" is not a remote (http/sse) MCP: OAuth does not apply`)
    }

    const ttl = clampTtl(input.ttlMs, this.deps.ttlMs ?? DEFAULT_LOGIN_SESSION_TTL_MS)
    const scope = input.scope ?? entry.auth?.scope
    let resolveManual!: (raw: string) => void
    const manualPromise = new Promise<string>(resolve => {
      resolveManual = resolve
    })
    const abort = new AbortController()
    const session: Session = {
      id: randomBytes(18).toString("base64url"),
      importId: entry.id,
      alias: entry.alias,
      scope,
      expiresAt: this.now() + ttl,
      status: "pending",
      authorizationUrl: "",
      pasted: false,
      abort,
      cancelReason: undefined,
      manual: { promise: manualPromise, resolve: resolveManual },
      done: Promise.resolve(),
      timers: [],
    }
    this.sessions.set(session.id, session)
    session.timers.push(
      setTimeout(() => {
        if (session.status !== "pending") return
        session.cancelReason = "expired"
        abort.abort()
      }, ttl)
    )
    for (const t of session.timers) t.unref?.()

    let gotUrl!: (url: string) => void
    const urlReady = new Promise<string>(resolve => {
      gotUrl = resolve
    })
    const options: McpOAuthLoginOptions = {
      importId: entry.id,
      alias: entry.alias,
      serverUrl: url,
      ...(scope ? { scope } : {}),
      ...(entry.auth?.authorizationParams ? { authorizationParams: entry.auth.authorizationParams } : {}),
      ...(client?.clientId ? { clientId: client.clientId } : {}),
      ...(client?.clientSecret ? { clientSecret: client.clientSecret } : {}),
      ...(client?.clientMetadataUrl ? { clientMetadataUrl: client.clientMetadataUrl } : {}),
      io,
      // The session's own timer ends it; this one only keeps the listener from outliving it.
      timeoutMs: ttl + 5_000,
      ...(this.deps.callbackPort !== undefined ? { callbackPort: this.deps.callbackPort } : {}),
      signal: abort.signal,
      onAuthorizationUrl: authorizationUrl => gotUrl(authorizationUrl.toString()),
      manualCallback: signal =>
        new Promise<string>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("login finished")), { once: true })
          void manualPromise.then(resolve)
        }),
    }
    const login = (this.deps.login ?? loginMcpOAuth)(options)
    let failedBeforeUrl: unknown
    session.done = login.then(
      async result => {
        await this.finishConnected(session, currentEntry, result.grantedScope, ctx.proxy)
      },
      error => {
        failedBeforeUrl = error
        this.finishFailed(session, error)
      }
    )
    const first = await Promise.race([urlReady, session.done.then(() => undefined)])
    if (first === undefined) {
      // Ended before a URL existed (discovery failed, client refused, …).
      this.sessions.delete(session.id)
      this.clearTimers(session)
      const rollback = async (): Promise<void> => {
        const config = await load()
        const current = config.imports.find(e => e.id === (createdEntry ? entry!.id : previousEntry!.id))
        if (createdEntry) {
          // Only drop our own import if nobody edited it since we saved it.
          if (current && sameValue(current, entry)) {
            await save({ ...config, imports: config.imports.filter(e => e.id !== entry!.id) })
          }
        } else if (previousEntry && current && changedFields) {
          const before = previousEntry
          const restored = revertLoginFields(current, before, entry!, changedFields)
          if (!sameValue(restored, current)) {
            await save({ ...config, imports: config.imports.map(e => (e.id === before.id ? restored : e)) })
          }
        }
      }
      if (createdEntry || previousEntry) {
        try {
          if (this.deps.save || this.deps.load) {
            const run = this.importsLock.then(rollback)
            this.importsLock = run.catch(() => undefined)
            await run
          } else await withImportsLock(rollback)
        } catch {
          // best-effort rollback; surface the original start failure
        }
      }
      throw new McpLoginError("start_failed", reasonOf(failedBeforeUrl ?? session.message ?? "the login could not start"))
    }
    session.authorizationUrl = first
    return {
      ...this.view(session),
      authorizationUrl: first,
      instruction:
        `Ask the person to open this link, sign in to "${entry.alias}" and approve the connection. ` +
        `If their browser is on another device, the page ends on an address starting with http://127.0.0.1 that will not load: ` +
        `ask them to copy that whole address and give it back, then call complete with it. The link works once and expires at ${new Date(session.expiresAt).toISOString()}.`,
    }
  }

  /**
   * Wait for the outcome, handing over the pasted callback URL first when there is one.
   * Never throws for a session that ended badly: that is its `status`.
   */
  async complete(input: { loginId: string; callbackUrl?: string; waitMs?: number }): Promise<McpLoginView> {
    this.sweep()
    const session = typeof input.loginId === "string" ? this.sessions.get(input.loginId) : undefined
    if (!session) throw new McpLoginError("unknown_login", "unknown or expired login: start a new one")
    if (input.callbackUrl !== undefined) {
      if (typeof input.callbackUrl !== "string" || input.callbackUrl.trim() === "" || input.callbackUrl.length > MAX_PASTE_LENGTH) {
        throw new McpLoginError("invalid_input", "callbackUrl must be the address the browser ended on")
      }
      if (TERMINAL.has(session.status)) {
        throw new McpLoginError("already_finished", "this connection is already finished: a callback can only be used once", session.id)
      }
      if (session.pasted) {
        throw new McpLoginError("callback_already_submitted", "a callback was already submitted for this connection", session.id)
      }
      session.pasted = true
      session.manual.resolve(input.callbackUrl)
    }
    const waitMs = Math.min(MAX_COMPLETE_WAIT_MS, Math.max(0, input.waitMs ?? DEFAULT_COMPLETE_WAIT_MS))
    if (!TERMINAL.has(session.status) && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        session.done,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, waitMs)
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    return this.view(session)
  }

  /** Stop a connection that is waiting. Idempotent for a finished one. */
  async cancel(loginId: string): Promise<McpLoginView> {
    this.sweep()
    const session = this.sessions.get(loginId)
    if (!session) throw new McpLoginError("unknown_login", "unknown or expired login")
    if (session.status === "pending") {
      session.cancelReason = "cancelled"
      session.abort.abort()
      await session.done
    }
    return this.view(session)
  }

  /** Every session still known, newest first. For tests and diagnostics. */
  list(): McpLoginView[] {
    this.sweep()
    return [...this.sessions.values()].map(s => this.view(s)).reverse()
  }

  private view(s: Session): McpLoginView {
    return {
      loginId: s.id,
      alias: s.alias,
      status: s.status,
      expiresAt: new Date(s.expiresAt).toISOString(),
      ...(s.tools ? { tools: s.tools } : {}),
      ...(s.grantedScope ? { grantedScope: s.grantedScope } : {}),
      ...(s.message ? { message: s.message } : {}),
    }
  }

  private async finishConnected(
    s: Session,
    entry: ImportedMcpEntry,
    grantedScope: string | undefined,
    proxy: McpLoginProxy | undefined
  ): Promise<void> {
    let message: string | undefined
    try {
      await (this.deps.markOAuth ?? defaultMarkOAuth)(entry.id, s.scope)
      let tools: string[] | undefined
      if (proxy) {
        await proxy.invalidate(entry.id)
        const listed = await proxy.listTools(entry.alias)
        if (listed.ok) tools = listed.tools.map(t => t.name)
        else message = `connected, but listing the tools failed: ${reasonOf(listed.error)}`
      }
      if (tools) s.tools = tools
    } catch (error) {
      message = `connected, but the import could not be updated: ${reasonOf(error)}`
    }
    if (grantedScope) s.grantedScope = grantedScope
    if (message) s.message = message
    this.settle(s, "connected")
  }

  private finishFailed(s: Session, error: unknown): void {
    const name = error instanceof Error ? error.name : ""
    const status: McpLoginStatus =
      s.cancelReason === "expired"
        ? "expired"
        : s.cancelReason === "cancelled"
          ? "cancelled"
          : name === "McpOAuthAuthorizationDeniedError"
            ? "denied"
            : "failed"
    s.message =
      status === "expired"
        ? "the time to approve ran out: start again"
        : status === "cancelled"
          ? "the connection was cancelled"
          : status === "denied"
            ? "the person declined the connection"
            : reasonOf(error)
    this.settle(s, status)
  }

  private settle(s: Session, status: McpLoginStatus): void {
    s.status = status
    this.clearTimers(s)
    // Drop the one-shot secrets this session held, then forget the session later.
    s.authorizationUrl = ""
    const forget = setTimeout(() => {
      if (this.sessions.get(s.id) === s) this.sessions.delete(s.id)
    }, FINISHED_RETENTION_MS)
    forget.unref?.()
    s.timers.push(forget)
  }

  private clearTimers(s: Session): void {
    for (const t of s.timers) clearTimeout(t)
    s.timers = []
  }

  private sweep(): void {
    const now = this.now()
    for (const s of this.sessions.values()) {
      if (s.status === "pending" && now >= s.expiresAt && !s.abort.signal.aborted) {
        s.cancelReason = "expired"
        s.abort.abort()
      }
    }
  }
}

async function defaultMarkOAuth(importId: string, scope: string | undefined): Promise<void> {
  await withImportsLock(async () => {
    const config = await loadImportedMcps()
    const entry = config.imports.find(e => e.id === importId)
    if (!entry) return
    if (entry.auth?.type === "oauth" && entry.auth.scope === scope) return
    const params = entry.auth?.authorizationParams
    const next: ImportedMcpEntry = {
      ...entry,
      auth: { type: "oauth", ...(scope ? { scope } : {}), ...(params ? { authorizationParams: params } : {}) },
    }
    await saveImportedMcps({ ...config, imports: config.imports.map(e => (e.id === importId ? next : e)) })
  })
}

let shared: McpLoginSessions | undefined

/** The daemon's one set of sessions, shared by the MCP tools and the HTTP routes. */
export function mcpLoginSessions(): McpLoginSessions {
  shared ??= new McpLoginSessions()
  return shared
}

/** Test seam: replace (or reset, with undefined) the shared sessions. */
export function setMcpLoginSessionsForTest(next: McpLoginSessions | undefined): void {
  shared = next
}
