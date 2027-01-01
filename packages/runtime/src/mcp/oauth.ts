/**
 * Generic OAuth 2.1 for imported MCP servers (RFC 9728 discovery, SEP-991
 * Client ID Metadata Documents or RFC 7591 dynamic client registration, PKCE).
 * Works for any remote MCP that answers
 * 401 + `WWW-Authenticate: Bearer resource_metadata=…`.
 *
 * Two modes share one provider:
 *   - daemon (default): reads the stored client + tokens, refreshes them
 *     through the SDK's `auth()`, and NEVER starts an interactive flow — when
 *     credentials are missing/revoked it throws `McpOAuthLoginRequiredError`
 *     naming `agentproto mcp login <alias>`.
 *   - interactive (`loginMcpOAuth`, used by `agentproto mcp login`): runs the
 *     browser consent on a loopback redirect and stores the result.
 *
 * Everything (DCR client, tokens, PKCE verifier) lives in ONE keychain item
 * per import (`mcpOAuthRef`), reached through the same `resolveMcpSecret` /
 * `storeMcpSecret` seam as header secrets — nothing secret is written to
 * `imported-mcps.json`, logs or errors.
 */

import { randomBytes } from "node:crypto"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import {
  auth,
  discoverOAuthServerInfo,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js"
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import { renderAuthReturnPage, type AuthReturnOutcome, SHARED_SLOT_NOTE_MARKER } from "@agentproto/auth"
import { getMcpCredentialDeps } from "./credential-deps.js"

export const MCP_OAUTH_CLIENT_NAME = "agentproto"

/** Public URL of the Client ID Metadata Document (SEP-991) hosted on the
 *  agentproto site: static JSON mirroring `docs/mcp/oauth-client-metadata.json`. */
export const DEFAULT_CLIENT_METADATA_URL = "https://agentproto.sh/oauth/client-metadata.json"

/** Fixed loopback port listed in the metadata document's `redirect_uris`.
 *  RFC 8252 §7.3 requires authorization servers to accept any port on
 *  `127.0.0.1` redirects, but a server doing literal exact matching against
 *  the document's list needs the port to agree, so the login listener prefers
 *  this port and falls back to an ephemeral one if it is already taken. */
export const DEFAULT_LOGIN_CALLBACK_PORT = 33418

/** Placeholder `redirect_uri` for daemon mode, where no flow ever starts. */
const DAEMON_REDIRECT_URL = "http://127.0.0.1/callback"

/** The OAuth 2.0 `/authorize` error codes that mean "this server refuses the
 *  client" rather than "the user said no" or "the request was malformed". */
const CLIENT_REFUSAL_ERRORS = new Set([
  "invalid_client",
  "unauthorized_client",
  "invalid_client_metadata",
  "invalid_redirect_uri",
])

/** SEP-991 requires an HTTPS URL with a non-root path, no credentials and no
 *  fragment (query strings are discouraged; the SDK's own check is just
 *  https + path). */
export function isValidClientMetadataUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === "https:" &&
      url.pathname !== "/" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === ""
    )
  } catch {
    return false
  }
}

/** Thrown when the authorization endpoint redirects back with an OAuth error. */
class McpOAuthAuthorizationDeniedError extends Error {
  constructor(
    readonly code: string,
    readonly description?: string
  ) {
    super(`oauth: authorization denied (${code})`)
    this.name = "McpOAuthAuthorizationDeniedError"
  }
}

/** Keychain ref of an import's OAuth state (same `<path>#<account>` shape as
 *  `mcpSecretRef`). */
export function mcpOAuthRef(importId: string): string {
  return `agentproto/mcp-import/${importId}#oauth:state`
}

/** Keychain ref of an import's own OAuth client (id + secret), kept apart from
 *  `mcpOAuthRef` so a fresh login's `reset()` never erases it. Written only
 *  after a successful login; `mcp logout` keeps it, `mcp remove` deletes it. */
export function mcpOAuthClientRef(importId: string): string {
  return `agentproto/mcp-import/${importId}#oauth:client`
}

/** Authorization-request parameters the flow owns: a caller can never set them. */
const RESERVED_AUTHORIZATION_PARAMS: ReadonlySet<string> = new Set([
  "client_id",
  "client_secret",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
  "response_type",
  "scope",
  "resource",
  "request",
  "request_uri",
  "response_mode",
  "client_assertion",
  "client_assertion_type",
  "dpop_jkt",
  "nonce",
])

/** Throws on a reserved key or an empty one. Messages never carry a value. */
export function assertAuthorizationParams(params: Record<string, string> | undefined): void {
  if (!params) return
  for (const key of Object.keys(params)) {
    if (key.trim() === "") throw new Error("oauth: an authorization parameter has an empty name")
    if (RESERVED_AUTHORIZATION_PARAMS.has(key.trim().toLowerCase())) {
      throw new Error(`oauth: authorization parameter "${key}" is managed by the login flow and cannot be set`)
    }
    if (typeof params[key] !== "string") throw new Error(`oauth: authorization parameter "${key}" must be text`)
  }
}

/** An own client as stored: bound to the exact server URL and the address of
 *  the authorization server it was obtained for. */
export interface StoredOwnClient {
  clientId: string
  clientSecret?: string
  serverUrl: string
  /** The authorization server address discovery used (not the issuer a
   *  metadata document claims for itself). */
  authorizationServer: string
  issuer?: string
}

const exactUrl = (value: string): string => new URL(value).href

/**
 * The stored own client. Only a missing (or empty) item means "no client":
 * a read failure or unreadable content throws, so a locked or broken store is
 * never mistaken for an absent client. Messages never carry the content.
 */
async function readStoredClient(io: McpOAuthSecretIO, importId: string): Promise<StoredOwnClient | undefined> {
  let raw: string | undefined
  try {
    raw = await io.read(mcpOAuthClientRef(importId))
  } catch {
    throw new McpOAuthUnavailableError("oauth: the stored client could not be read from the secret store; nothing was changed")
  }
  if (!raw) return undefined
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    if (typeof o.client_id !== "string" || o.client_id === "" || typeof o.server_url !== "string" || typeof o.authorization_server !== "string") {
      throw new Error("shape")
    }
    return {
      clientId: o.client_id,
      serverUrl: o.server_url,
      authorizationServer: o.authorization_server,
      ...(typeof o.client_secret === "string" && o.client_secret ? { clientSecret: o.client_secret } : {}),
      ...(typeof o.issuer === "string" && o.issuer ? { issuer: o.issuer } : {}),
    }
  } catch {
    throw new Error("oauth: the stored client is unreadable; nothing was changed — pass your client again (--client-file)")
  }
}

function serializeOwnClient(c: StoredOwnClient): string {
  return JSON.stringify({
    client_id: c.clientId,
    ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
    server_url: c.serverUrl,
    authorization_server: c.authorizationServer,
    ...(c.issuer ? { issuer: c.issuer } : {}),
  })
}

/** Remove every OAuth item (login state and own client) of an import. Used by
 *  each way of removing an import. */
export async function removeMcpOAuthItems(importId: string, io: McpOAuthSecretIO): Promise<void> {
  // Try both: a failure on the first must not leave the client secret behind.
  const results = await Promise.allSettled([
    io.write(mcpOAuthRef(importId), ""),
    io.write(mcpOAuthClientRef(importId), ""),
  ])
  const failed = results.find(r => r.status === "rejected")
  if (failed) throw new Error("oauth: an OAuth item of this import could not be erased from the secret store")
}

/** `removeMcpOAuthItems` through the daemon's secret store, when it has one. A
 *  store failure never blocks removing the import itself. */
export async function removeMcpOAuthItemsBestEffort(importId: string): Promise<void> {
  const io = fromCredentialDeps()
  if (!io) return
  await removeMcpOAuthItems(importId, io).catch(() => {})
}

/** Replace every occurrence of the secret (raw and URL-encoded) in a message. */
function scrubSecret(text: string, secret: string | undefined, clientId?: string): string {
  if (!secret) return text
  const forms = new Set([
    secret,
    encodeURIComponent(secret),
    new URLSearchParams({ s: secret }).toString().slice(2),
    JSON.stringify(secret).slice(1, -1),
  ])
  if (clientId) {
    // The HTTP Basic credential (RFC 6749 §2.3.1), raw and form-encoded.
    for (const [i, s] of [
      [clientId, secret],
      [encodeURIComponent(clientId), encodeURIComponent(secret)],
    ] as const) {
      forms.add(Buffer.from(`${i}:${s}`).toString("base64"))
    }
  }
  let out = text
  for (const f of forms) out = out.split(f).join("[redacted]")
  return out
}

/** What a connection config carries to opt into OAuth. Serializable on
 *  purpose: `mcpConfigKey` hashes the whole config. */
export interface McpOAuthConfig {
  importId: string
  alias: string
  scope?: string
}

export interface McpOAuthState {
  /** Origin the credentials were obtained from. Never presented elsewhere. */
  serverOrigin: string
  clientInformation?: OAuthClientInformationMixed
  tokens?: OAuthTokens
  codeVerifier?: string
  state?: string
}

export interface McpOAuthSecretIO {
  read(ref: string): Promise<string | undefined>
  write(ref: string, value: string): Promise<void>
}

export class McpOAuthLoginRequiredError extends Error {
  constructor(alias: string, reason?: string) {
    super(
      `oauth login required for import "${alias}"${reason ? ` (${reason})` : ""} — ask the person to connect it (mcp_login_start {"alias":"${alias}"}) or run: agentproto mcp login ${alias}`
    )
    this.name = "McpOAuthLoginRequiredError"
  }
}

/** A transient failure reaching the authorization server (network, 5xx, 429, unreadable answer).
 *  The stored tokens are still good; the caller should not ask for a new sign-in. */
export class McpOAuthUnavailableError extends Error {
  readonly kind = "unavailable" as const
  constructor(message: string, readonly cause?: unknown) {
    super(message)
    this.name = "McpOAuthUnavailableError"
  }
}

/** The authorization server explicitly refused the stored credentials (e.g. invalid_grant).
 *  A new sign-in is required. */
export class McpOAuthTokensRefusedError extends McpOAuthLoginRequiredError {
  readonly kind = "refused" as const
  constructor(alias: string, reason?: string) {
    super(alias, reason)
    this.name = "McpOAuthTokensRefusedError"
  }
}

export type OAuthFailureState = { current: Error | undefined }

export function isMcpOAuthUnavailableError(error: unknown): error is McpOAuthUnavailableError {
  return error instanceof McpOAuthUnavailableError
}

export function isMcpOAuthTokensRefusedError(error: unknown): error is McpOAuthTokensRefusedError {
  return error instanceof McpOAuthTokensRefusedError || error instanceof McpOAuthLoginRequiredError
}

/** Wrap a transport fetch so transient token-endpoint failures and explicit
 *  refresh-token refusals become typed OAuth outcomes. Token requests are
 *  recognized by body (grant_type), not by URL shape. */
export function wrapOAuthFetch(base: FetchLike, alias: string, failure?: OAuthFailureState): FetchLike {
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase()
    const rawBody = init?.body
    const body =
      typeof rawBody === "string"
        ? rawBody
        : rawBody instanceof URLSearchParams
          ? rawBody.toString()
          : ""
    const isTokenGrantPost = method === "POST" && /(^|&)grant_type=(refresh_token|authorization_code)(&|$)/.test(body)
    let res: Response
    try {
      res = await base(input, init)
    } catch (err) {
      if (isTokenGrantPost) {
        const unavailable = new McpOAuthUnavailableError(
          `oauth token endpoint unreachable for import "${alias}": service cannot be reached`,
          err
        )
        if (failure) failure.current = unavailable
        throw unavailable
      }
      throw err
    }
    if (!isTokenGrantPost) return res
    if (res.status === 429 || res.status >= 500) {
      const unavailable = new McpOAuthUnavailableError(
        `oauth token endpoint unavailable for import "${alias}": service cannot be reached (HTTP ${res.status})`
      )
      if (failure) failure.current = unavailable
      throw unavailable
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      let bodyJson: { error?: unknown } | undefined
      try {
        bodyJson = (await res.clone().json()) as { error?: unknown }
      } catch {
        const unavailable = new McpOAuthUnavailableError(
          `oauth token endpoint returned an unreadable response for import "${alias}": service cannot be reached`
        )
        if (failure) failure.current = unavailable
        throw unavailable
      }
      const code = typeof bodyJson?.error === "string" ? bodyJson.error : undefined
      if (code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client") {
        const refused = new McpOAuthTokensRefusedError(alias, "refresh token expired or revoked")
        if (failure) failure.current = refused
        throw refused
      }
      if (failure) failure.current = undefined
      return res
    }
    if (failure) failure.current = undefined
    return res
  }
}

export interface McpOAuthProviderOptions {
  importId: string
  alias: string
  serverUrl: string
  scope?: string
  io: McpOAuthSecretIO
  /** Client ID Metadata Document URL to present to servers that advertise
   *  `client_id_metadata_document_supported`. Defaults to
   *  `DEFAULT_CLIENT_METADATA_URL`. Ignored when `clientId` is set. */
  clientMetadataUrl?: string
  /** Pre-registered public client_id; takes priority over metadata documents
   *  and dynamic client registration. */
  clientId?: string
  /** Secret of a confidential `clientId`. Never logged, never put in an error. */
  clientSecret?: string
  /** The stored own client `clientId`/`clientSecret` came from: its server URL
   *  and issuer are checked before the secret is used. */
  boundClient?: StoredOwnClient
  /** Present only for the interactive login; absent = daemon mode. */
  interactive?: {
    redirectUrl: string
    onAuthorize: (url: URL) => void | Promise<void>
  }
  /** Per-connection failure state shared with the wrapped transport fetch. */
  failure?: OAuthFailureState
}

export class McpOAuthProvider implements OAuthClientProvider {
  private readonly ref: string
  private readonly origin: string
  private cache: McpOAuthState | undefined
  private loaded = false

  constructor(private readonly opts: McpOAuthProviderOptions) {
    this.ref = mcpOAuthRef(opts.importId)
    this.origin = new URL(opts.serverUrl).origin
  }

  get redirectUrl(): string {
    return this.opts.interactive?.redirectUrl ?? DAEMON_REDIRECT_URL
  }

  /** SEP-991: the SDK reads this only when the server's authorization-server
   *  metadata says `client_id_metadata_document_supported: true`; otherwise it
   *  keeps using dynamic client registration (or the stored/pre-registered
   *  client info, which always comes first). */
  get clientMetadataUrl(): string | undefined {
    if (this.opts.clientId) return undefined
    return this.opts.clientMetadataUrl ?? DEFAULT_CLIENT_METADATA_URL
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: MCP_OAUTH_CLIENT_NAME,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.opts.scope ? { scope: this.opts.scope } : {}),
    }
  }

  /** Current stored state, or undefined when absent or bound to another origin. */
  private async load(): Promise<McpOAuthState | undefined> {
    if (!this.loaded) {
      this.loaded = true
      this.cache = undefined
      const raw = await this.opts.io.read(this.ref).catch((err: unknown) => {
        // Absent as far as the flow goes (it will ask to sign in), but say why when
        // the connection only exists in the shared slot of the default home.
        if (err instanceof Error && err.message.includes(SHARED_SLOT_NOTE_MARKER)) console.warn(`[mcp-oauth] ${err.message}`)
        return undefined
      })
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as McpOAuthState
          if (parsed && typeof parsed === "object" && parsed.serverOrigin === this.origin) {
            this.cache = parsed
          }
        } catch {
          // corrupt blob → treated as absent
        }
      }
    }
    return this.cache
  }

  private async update(patch: Partial<McpOAuthState>): Promise<void> {
    const next: McpOAuthState = { ...(await this.load()), serverOrigin: this.origin, ...patch }
    for (const k of Object.keys(next) as (keyof McpOAuthState)[]) {
      if (next[k] === undefined) delete next[k]
    }
    await this.opts.io.write(this.ref, JSON.stringify(next))
    this.cache = next
    this.loaded = true
  }

  /** Drop everything stored for this import (fresh login starts here). */
  async reset(): Promise<void> {
    if (!this.opts.interactive) {
      // Non-interactive (daemon) connection: the SDK may call reset() via
      // invalidateCredentials("all") on refusals such as invalid_client /
      // unauthorized_client. Do not erase stored access; the refusal is reported
      // and the person decides whether to re-login.
      this.cache = undefined
      this.loaded = false
      return
    }
    await this.opts.io.write(this.ref, JSON.stringify({ serverOrigin: this.origin }))
    this.cache = { serverOrigin: this.origin }
    this.loaded = true
  }

  async expectedState(): Promise<string | undefined> {
    return (await this.load())?.state
  }

  async state(): Promise<string> {
    const state = randomBytes(24).toString("base64url")
    await this.update({ state })
    return state
  }

  /** The authorization server's metadata (cached per provider), read lazily. */
  private asInfo: Promise<{ url: string; tokenEndpoint: string }> | undefined
  private authorizationServer(): Promise<{ url: string; tokenEndpoint: string }> {
    this.asInfo ??= discoverOAuthServerInfo(this.opts.serverUrl, {
      fetchFn: boundedFetch(fetch, METADATA_TIMEOUT_MS),
    }).then(
      info => {
        const meta = info.authorizationServerMetadata as { token_endpoint?: unknown } | undefined
        const url = String(info.authorizationServerUrl)
        return {
          url,
          // Without metadata the SDK falls back to /token on the server's own address.
          tokenEndpoint: typeof meta?.token_endpoint === "string" ? meta.token_endpoint : new URL("/token", url).href,
        }
      },
      () => {
        throw new McpOAuthUnavailableError(
          `oauth: could not read the authorization server's metadata for import "${this.opts.alias}" to check where the client secret may go`
        )
      }
    )
    return this.asInfo
  }

  /** Before a secret is handed to the SDK: the token endpoint must be https
   *  (or loopback), and a stored client must belong to this exact server URL
   *  and this authorization server's issuer. Otherwise nothing is sent. */
  private async allowSecret(stored: StoredOwnClient | undefined): Promise<string> {
    if (stored && exactUrl(stored.serverUrl) !== exactUrl(this.opts.serverUrl)) {
      throw new McpOAuthLoginRequiredError(this.opts.alias, "the stored client belongs to another server")
    }
    const as = await this.authorizationServer()
    if (!isSafeEndpoint(as.tokenEndpoint)) {
      throw new Error("oauth: refusing to use a client secret with a token endpoint that is not https")
    }
    if (stored && exactUrl(stored.authorizationServer) !== exactUrl(as.url)) {
      throw new McpOAuthLoginRequiredError(this.opts.alias, "the stored client belongs to another authorization server")
    }
    return as.url
  }

  /** The explicit client of this provider, else the stored own client. */
  private async ownClient(): Promise<StoredOwnClient | undefined> {
    if (this.opts.clientId) {
      return {
        clientId: this.opts.clientId,
        ...(this.opts.clientSecret ? { clientSecret: this.opts.clientSecret } : {}),
        serverUrl: this.opts.serverUrl,
        authorizationServer: "",
      }
    }
    return readStoredClient(this.opts.io, this.opts.importId)
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const info = (await this.load())?.clientInformation
    const own = await this.ownClient()
    if (own && (!info || info.client_id === own.clientId)) {
      if (own.clientSecret) {
        // The SDK discards the client when its own discovery picks another server.
        const verified = await this.allowSecret(this.opts.clientId ? this.opts.boundClient : own)
        return { ...(info ?? {}), client_id: own.clientId, client_secret: own.clientSecret, issuer: verified } as OAuthClientInformationMixed
      }
      return info ?? { client_id: own.clientId }
    }
    if (info) return info
    if (!this.opts.interactive) {
      throw new McpOAuthLoginRequiredError(this.opts.alias, "no stored client")
    }
    return undefined
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    // An own client's secret lives only in its own item, never in the login state.
    if (this.opts.clientSecret && info.client_id === this.opts.clientId) {
      const { client_secret: _omit, ...rest } = info as OAuthClientInformationMixed & { client_secret?: string }
      await this.update({ clientInformation: rest as OAuthClientInformationMixed })
      return
    }
    await this.update({ clientInformation: info })
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.load())?.tokens
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.update({ tokens })
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.opts.interactive) {
      const failure = this.opts.failure?.current
      if (failure) throw failure
      throw new McpOAuthTokensRefusedError(this.opts.alias, "authorization expired or revoked")
    }
    await this.opts.interactive.onAuthorize(url)
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.update({ codeVerifier })
  }

  async codeVerifier(): Promise<string> {
    const v = (await this.load())?.codeVerifier
    if (!v) throw new Error("oauth: no PKCE code verifier saved — restart the login")
    return v
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery"
  ): Promise<void> {
    if (scope === "discovery") return
    if (scope === "all") return this.reset()
    const patch: Partial<McpOAuthState> =
      scope === "client"
        ? { clientInformation: undefined }
        : scope === "tokens"
          ? { tokens: undefined }
          : { codeVerifier: undefined }
    await this.update(patch)
  }
}

/** The daemon-mode provider for a connection config, backed by the keychain
 *  seam the daemon registered via `setMcpCredentialDeps`.
 *
 * `io` lets a caller that already holds the resolved secret functions (the
 * CLI's own `KeychainStore`-backed IO, or a daemon call site that already
 * fetched `getMcpCredentialDeps()`) pass them in directly. Prefer this over
 * the `getMcpCredentialDeps()` fallback: `@agentproto/runtime`'s multi-entry
 * tsup build (`splitting: false`) gives `./mcp-oauth`, `./mcp-client-pool`
 * and `./mcp-credential-deps` each their OWN bundled copy of
 * `mcp/credential-deps.ts`'s module state, so a `setMcpCredentialDeps` call
 * reached through one subpath is invisible to `getMcpCredentialDeps()`
 * reached through another — the fallback only actually works when both ends
 * happen to be inlined into the same chunk (true for `./index`, false for a
 * direct subpath import like the CLI's). */
export function createDaemonOAuthProvider(
  oauth: McpOAuthConfig,
  serverUrl: string,
  io?: McpOAuthSecretIO,
  failure?: OAuthFailureState
): McpOAuthProvider {
  const resolved = io ?? fromCredentialDeps()
  if (!resolved) {
    throw new Error(
      `import "${oauth.alias}" uses oauth but no keychain secret store is configured`
    )
  }
  return new McpOAuthProvider({
    importId: oauth.importId,
    alias: oauth.alias,
    serverUrl,
    ...(oauth.scope ? { scope: oauth.scope } : {}),
    io: resolved,
    ...(failure ? { failure } : {}),
  })
}

/**
 * Return a fresh access token for an imported MCP OAuth server. Refreshes when
 * the stored token is no longer valid. Never starts an interactive flow.
 */
export async function getFreshMcpOAuthAccessToken(opts: {
  importId: string
  alias: string
  serverUrl: string
  scope?: string
  io?: McpOAuthSecretIO
}): Promise<string> {
  const failure: OAuthFailureState = { current: undefined }
  const provider = createDaemonOAuthProvider(
    { importId: opts.importId, alias: opts.alias, ...(opts.scope ? { scope: opts.scope } : {}) },
    opts.serverUrl,
    opts.io,
    failure,
  )
  const result = await auth(provider, {
    serverUrl: opts.serverUrl,
    fetchFn: wrapOAuthFetch(fetch as unknown as FetchLike, opts.alias, failure),
    ...(opts.scope ? { scope: opts.scope } : {}),
  }).catch((err: unknown) => {
    if (failure.current) throw failure.current
    throw err
  })
  if (result !== "AUTHORIZED") {
    throw new McpOAuthLoginRequiredError(opts.alias)
  }
  const tokens = await provider.tokens()
  const access = tokens?.access_token
  if (!access) throw new McpOAuthLoginRequiredError(opts.alias, "no access token")
  return access
}

/** The keychain seam the daemon registered, as an OAuth secret store. */
export function fromCredentialDeps(): McpOAuthSecretIO | undefined {
  const deps = getMcpCredentialDeps()
  if (!deps.resolveMcpSecret || !deps.storeMcpSecret) return undefined
  return { read: deps.resolveMcpSecret, write: deps.storeMcpSecret }
}

export interface McpOAuthLoginOptions {
  importId: string
  alias: string
  serverUrl: string
  scope?: string
  io: McpOAuthSecretIO
  /** Override the Client ID Metadata Document URL for this login. */
  clientMetadataUrl?: string
  /** Pre-registered public client_id (mutually exclusive with `clientMetadataUrl`). */
  clientId?: string
  /** Secret of the pre-registered client (requires `clientId` and `scope`). */
  clientSecret?: string
  /** Extra query parameters for the authorization URL (never the reserved ones). */
  authorizationParams?: Record<string, string>
  /** Preferred loopback port for the callback listener; falls back to an
   *  ephemeral port when busy. Defaults to `DEFAULT_LOGIN_CALLBACK_PORT`. */
  callbackPort?: number
  /** Called with the consent URL once discovery + registration are done;
   *  print and/or open it. The scope being requested is in `url.searchParams`. */
  onAuthorizationUrl: (url: URL) => void | Promise<void>
  timeoutMs?: number
  /**
   * Second path to the same result: resolve with the full callback URL the
   * user pasted (`http://127.0.0.1:PORT/callback?code=…&state=…`). The
   * loopback listener stays open (the registered `redirect_uri` is still the
   * listener's), and whichever arrives first settles the login. Called after
   * the consent URL was shown; `signal` aborts when the login finished.
   * The URL's code/state are validated like a loopback hit and never logged.
   */
  manualCallback?: (signal: AbortSignal) => Promise<string>
  /** Ends the login early (the listener closes, no code exchange happens):
   *  the call rejects with `oauth: login cancelled`. */
  signal?: AbortSignal
}

export interface McpOAuthLoginResult {
  /** Scope string the server actually granted, when it reports one. */
  grantedScope?: string
}

export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000

/** What RFC 9207 lets a client check: the issuer the server's metadata names,
 *  and whether the server announced it puts `iss` in authorization responses
 *  (`authorization_response_iss_parameter_supported`). */
export interface IssuerExpectation {
  issuer: string
  /** True only when the server announced `iss` support: then it must be there. */
  required: boolean
}

/** Checks the `iss` of an authorization response; returns a refusal message,
 *  or undefined when the response may proceed. */
export type IssuerCheck = (iss: string | null) => Promise<string | undefined>

/**
 * RFC 9207 §2.4, at the source: a present `iss` must equal the metadata's
 * issuer by simple string comparison (RFC 3986 §6.2.1), whatever the server
 * announced; an absent `iss` is refused only when the server announced
 * support for it, so servers that never send it keep working.
 */
export function checkAuthorizationIssuer(
  iss: string | null,
  expectation: IssuerExpectation | undefined
): string | undefined {
  if (!expectation) return undefined
  if (iss === null || iss === "") {
    return iss === "" || expectation.required
      ? "oauth: the authorization response has no issuer (iss) although the server announced it — refusing it"
      : undefined
  }
  if (iss !== expectation.issuer) {
    return `oauth: the authorization response came from a different issuer ("${iss.slice(0, 200)}") than this server's ("${expectation.issuer}") — refusing it`
  }
  return undefined
}

/**
 * Extract and validate `code` + `state` from a pasted callback URL. Errors
 * never echo the URL, code or state (they are credentials in flight).
 */
export async function parseAuthorizationCallback(
  raw: string,
  stateOk: (state: string) => Promise<boolean>,
  issuerCheck?: IssuerCheck
): Promise<{ code: string; state: string }> {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error("oauth: the pasted callback is not a valid URL (expected http://127.0.0.1:PORT/callback?code=…&state=…)")
  }
  const q = url.searchParams
  const error = q.get("error")
  if (error) throw new McpOAuthAuthorizationDeniedError(error, q.get("error_description") ?? undefined)
  const code = q.get("code")
  const state = q.get("state")
  if (!code) throw new Error("oauth: the pasted callback URL has no authorization code")
  if (!state || !(await stateOk(state))) {
    throw new Error("oauth: the pasted callback URL has a missing or mismatched state — refusing it")
  }
  const refusal = await issuerCheck?.(q.get("iss"))
  if (refusal) throw new Error(refusal)
  return { code, state }
}

/**
 * Interactive login: PKCE consent on a one-shot loopback listener
 * (127.0.0.1, preferred fixed port with ephemeral fallback, `state`-checked).
 * Starts from a clean slate so the registered `redirect_uri` always matches
 * the listener. The client id comes from (in priority order) `clientId`, a
 * Client ID Metadata Document when the server advertises one, or dynamic
 * client registration.
 */
export async function loginMcpOAuth(opts: McpOAuthLoginOptions): Promise<McpOAuthLoginResult> {
  const startedAt = Date.now()
  if (opts.clientId !== undefined && opts.clientMetadataUrl !== undefined) {
    throw new Error("oauth: pass either clientId or clientMetadataUrl, not both")
  }
  if (opts.clientId !== undefined && opts.clientId.trim() === "") {
    throw new Error("oauth: clientId must not be empty")
  }
  if (opts.clientSecret !== undefined && opts.clientSecret === "") {
    throw new Error("oauth: clientSecret must not be empty")
  }
  if (opts.clientSecret !== undefined && opts.clientId === undefined) {
    throw new Error("oauth: a client secret needs its clientId")
  }
  assertAuthorizationParams(opts.authorizationParams)
  if (opts.clientMetadataUrl !== undefined && !isValidClientMetadataUrl(opts.clientMetadataUrl)) {
    throw new Error(
      `oauth: invalid client metadata URL '${opts.clientMetadataUrl}' — use an HTTPS URL with a non-root path`
    )
  }
  if (
    opts.callbackPort !== undefined &&
    (!Number.isInteger(opts.callbackPort) || opts.callbackPort < 1 || opts.callbackPort > 65_535)
  ) {
    throw new Error("oauth: callbackPort must be an integer between 1 and 65535")
  }
  // No client given and no metadata document asked for: a reconnection reuses
  // the own client stored by an earlier successful login (secret included).
  let clientId = opts.clientId
  let clientSecret = opts.clientSecret
  let clientFromCaller = opts.clientId !== undefined
  let usedStoredClient = false
  let storedClient: StoredOwnClient | undefined
  if (clientId === undefined && opts.clientMetadataUrl === undefined) {
    const stored = await readStoredClient(opts.io, opts.importId)
    if (stored) {
      if (exactUrl(stored.serverUrl) !== exactUrl(opts.serverUrl)) {
        throw new Error(
          "oauth: the stored client was made for another server; pass your client again (--client-file) — nothing was sent"
        )
      }
      storedClient = stored
      clientId = stored.clientId
      clientSecret = stored.clientSecret
      clientFromCaller = false
      usedStoredClient = true
    }
  }
  if (clientSecret && !opts.scope) {
    throw new Error("oauth: pass a scope; without one every scope the server advertises would be requested")
  }
  // Keep the new attempt's state apart from the working stored tokens: the real
  // store is only replaced after a successful login, so cancel/refusal/timeout or
  // a daemon restart mid-way leaves the old access usable.
  const realIO = opts.io
  const staged = new Map<string, string>()
  const attemptIO: McpOAuthSecretIO = {
    read: async ref => staged.get(ref),
    write: async (ref, value) => void staged.set(ref, value),
  }
  let provider: McpOAuthProvider | undefined
  const stateOk = async (s: string): Promise<boolean> => {
    const expected = await provider?.expectedState()
    return expected !== undefined && expected === s
  }
  // Started once the fetch wrapper exists (below), before the consent URL is
  // shown, so a callback can never arrive ahead of it.
  let expectation: Promise<IssuerExpectation | undefined> | undefined
  let discoveredServer: string | undefined
  const issuerCheck: IssuerCheck = async iss => {
    try {
      return checkAuthorizationIssuer(iss, await expectation)
    } catch {
      return "oauth: could not read the authorization server's metadata to verify the response issuer — refusing it"
    }
  }
  const callback = await listenForCallback(
    opts.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    stateOk,
    issuerCheck,
    opts.callbackPort ?? DEFAULT_LOGIN_CALLBACK_PORT
  )
  // The token/registration endpoint can reject a client with invalid_client
  // after the SDK has already invalidated and lost the error — watch POST
  // responses so the refusal still gets a clear message instead of a generic
  // retry failure. Cleared before each auth() attempt and only used when the
  // thrown error carries no structured OAuth error of its own.
  let refusal: { error: string; description?: string } | undefined
  const fetchFn: typeof fetch = async (input, init) => {
    const response = await fetch(input, init)
    const isPost = (init?.method ?? "GET").toUpperCase() === "POST"
    if (isPost && !response.ok) {
      try {
        const body = (await response.clone().json()) as {
          error?: unknown
          error_description?: unknown
        }
        if (typeof body?.error === "string" && CLIENT_REFUSAL_ERRORS.has(body.error)) {
          refusal = {
            error: body.error,
            ...(typeof body.error_description === "string"
              ? { description: body.error_description }
              : {}),
          }
        }
      } catch {
        // not a JSON OAuth error response
      }
    }
    return response
  }
  try {
    provider = new McpOAuthProvider({
      importId: opts.importId,
      alias: opts.alias,
      serverUrl: opts.serverUrl,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.clientMetadataUrl ? { clientMetadataUrl: opts.clientMetadataUrl } : {}),
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(storedClient ? { boundClient: storedClient } : {}),
      io: attemptIO,
      interactive: {
        redirectUrl: callback.redirectUrl,
        onAuthorize: async url => {
          for (const [k, v] of Object.entries(opts.authorizationParams ?? {})) url.searchParams.set(k, v)
          await opts.onAuthorizationUrl(url)
        },
      },
    })
    await provider.reset()
    const authOpts = {
      serverUrl: opts.serverUrl,
      fetchFn,
      ...(opts.scope ? { scope: opts.scope } : {}),
    }
    expectation = discoverOAuthServerInfo(opts.serverUrl, {
      fetchFn: boundedFetch(fetchFn, METADATA_TIMEOUT_MS),
    }).then(info => {
      discoveredServer = String(info.authorizationServerUrl)
      const meta = info.authorizationServerMetadata as
        | { issuer?: unknown; authorization_response_iss_parameter_supported?: unknown }
        | undefined
      if (typeof meta?.issuer !== "string") return undefined
      return {
        issuer: meta.issuer,
        required: meta.authorization_response_iss_parameter_supported === true,
      }
    })
    expectation.catch(() => {}) // surfaced through issuerCheck, never unhandled
    refusal = undefined
    const first = await auth(provider, authOpts)
    if (first === "AUTHORIZED") return await grantedOf(provider)
    const manual = new AbortController()
    let code: string
    try {
      const paths = [callback.result]
      if (opts.signal) {
        const aborted = new Promise<never>((_, reject) => {
          const fail = (): void => reject(new Error("oauth: login cancelled"))
          if (opts.signal!.aborted) fail()
          else opts.signal!.addEventListener("abort", fail, { once: true })
        })
        aborted.catch(() => {})
        paths.push(aborted)
      }
      if (opts.manualCallback) {
        const pasted = opts
          .manualCallback(manual.signal)
          .then(raw => parseAuthorizationCallback(raw, stateOk, issuerCheck))
        pasted.catch(() => {}) // a loser (or aborted) path must not go unhandled
        paths.push(pasted)
      }
      ;({ code } = await Promise.race(paths))
    } finally {
      manual.abort()
    }
    refusal = undefined
    const second = await auth(provider, { ...authOpts, authorizationCode: code })
    if (second !== "AUTHORIZED") throw new Error("oauth: authorization code exchange did not complete")
    const granted = await grantedOf(provider)
    if (opts.signal?.aborted) throw new Error("oauth: login cancelled")
    if (Date.now() - startedAt > (opts.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS)) {
      throw new Error("oauth: login timed out before storing tokens")
    }
    // Replace the stored tokens only after a successful login.
    const ref = mcpOAuthRef(opts.importId)
    const value = staged.get(ref)
    if (value !== undefined) {
      try {
        await realIO.write(ref, value)
      } catch (err) {
        throw new Error(
          `oauth: failed to store the new login (old access kept): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    // The own client (with its secret) is kept only after a login that worked,
    // bound to this exact server URL and its authorization server's issuer.
    const clientRef = mcpOAuthClientRef(opts.importId)
    if (clientFromCaller && clientId && clientSecret) {
      let bound: IssuerExpectation | undefined
      try {
        bound = await expectation
      } catch {
        bound = undefined
      }
      if (!discoveredServer) {
        throw new Error(
          "oauth: the login worked, but the authorization server could not be identified, so the client was not stored; try again"
        )
      }
      const issuer = bound?.issuer
      try {
        await realIO.write(
          clientRef,
          serializeOwnClient({
            clientId,
            clientSecret,
            serverUrl: exactUrl(opts.serverUrl),
            authorizationServer: discoveredServer,
            ...(issuer ? { issuer } : {}),
          })
        )
      } catch {
        throw new Error(
          "oauth: the new login was stored but its client could not be; run the login again so it can renew"
        )
      }
    } else if (!usedStoredClient) {
      // This login used another kind of client: an old own client must not
      // shadow it when the daemon renews, nor stay in the secret store.
      let had: boolean
      try {
        had = Boolean(await realIO.read(clientRef))
      } catch {
        throw new Error("oauth: logged in, but the previously stored client could not be checked; remove it with 'mcp remove' if it is no longer wanted")
      }
      if (had) {
        try {
          await realIO.write(clientRef, "")
        } catch {
          throw new Error("oauth: logged in, but the previously stored client could not be removed from the secret store")
        }
      }
    }
    // The browser page says "received" only once the code exchange succeeded.
    await callback.complete({ ok: true })
    return granted
  } catch (error) {
    const described = describeLoginFailure(error, {
      redirectUrl: callback.redirectUrl,
      ...(clientId ? { clientId } : {}),
      ...(opts.clientMetadataUrl
        ? { metadataUrl: opts.clientMetadataUrl }
        : { metadataUrl: DEFAULT_CLIENT_METADATA_URL }),
      ...(refusal ? { refusal } : {}),
    })
    if (clientSecret) {
      described.message = scrubSecret(described.message, clientSecret, clientId)
      if (described.stack) described.stack = scrubSecret(described.stack, clientSecret, clientId)
      delete (described as { cause?: unknown }).cause
    }
    await callback.complete({ ok: false, message: described.message })
    throw described
  } finally {
    callback.close()
  }
}

interface LoginFailureContext {
  redirectUrl: string
  clientId?: string
  metadataUrl: string
  refusal?: { error: string; description?: string }
}

/** Turn SDK/flow failures into actionable messages, especially a server
 *  refusing our client_id (metadata document or pre-registered id). */
function describeLoginFailure(error: unknown, ctx: LoginFailureContext): Error {
  const fromCallback =
    error instanceof McpOAuthAuthorizationDeniedError
      ? { error: error.code, ...(error.description ? { description: error.description } : {}) }
      : undefined
  const errorCode =
    error && typeof error === "object" && "errorCode" in error && typeof error.errorCode === "string"
      ? error.errorCode
      : undefined
  const fromSdk = errorCode
    ? {
        error: errorCode,
        ...(error instanceof Error ? { description: error.message } : {}),
      }
    : undefined
  // Prefer a structured error from the SDK/callback; the captured HTTP refusal
  // is only a fallback for the SDK's post-invalidation generic retry error.
  const refused =
    (fromCallback && CLIENT_REFUSAL_ERRORS.has(fromCallback.error) ? fromCallback : undefined) ??
    (fromSdk && CLIENT_REFUSAL_ERRORS.has(fromSdk.error) ? fromSdk : undefined) ??
    ctx.refusal
  if (refused) {
    const which = ctx.clientId
      ? `pre-registered client_id "${ctx.clientId}"`
      : `client metadata document ${ctx.metadataUrl}`
    const detail = `(${refused.error}${refused.description ? `: ${refused.description}` : ""})`
    const hint = ctx.clientId
      ? `Check that the client_id is registered on this server and allows the redirect URI ${ctx.redirectUrl}.`
      : `Check that ${ctx.metadataUrl} is publicly reachable over HTTPS and lists the exact redirect URI ${ctx.redirectUrl}; ` +
        `alternatively pass a client_id already registered at the server with --client-id.`
    return new Error(`oauth: the authorization server refused the client ${detail} — ${which} was not accepted. ${hint}`)
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes("does not support dynamic client registration")) {
    return new Error(
      "oauth: this authorization server does not advertise client ID metadata documents and does not support dynamic client registration — pass --client-id with a client_id already registered at the server"
    )
  }
  if (message.includes("clientMetadataUrl must be a valid HTTPS URL")) {
    return new Error(
      `oauth: invalid client metadata URL ${ctx.metadataUrl} — use an HTTPS URL with a non-root path`
    )
  }
  return error instanceof Error ? error : new Error(message)
}

async function grantedOf(provider: McpOAuthProvider): Promise<McpOAuthLoginResult> {
  const scope = (await provider.tokens())?.scope
  return scope ? { grantedScope: scope } : {}
}

type CallbackOutcome = { ok: true } | { ok: false; message: string }

interface CallbackListener {
  redirectUrl: string
  /** Settles on the first valid callback; rejects on denial or timeout. */
  result: Promise<{ code: string; state: string }>
  /** Finish the browser response of the accepted callback (a no-op when the
   *  code came from the manual paste path or the connection is gone). */
  complete(outcome: CallbackOutcome): Promise<void>
  close(): void
}

/** Answer the browser with the shared return page (escaped, no-store, locked-down CSP). */
function respondWithPage(res: ServerResponse, outcome: AuthReturnOutcome): void {
  const page = renderAuthReturnPage(outcome)
  res.writeHead(page.status, page.headers).end(page.body)
}

/** The listener (and its result promise) exist before the consent URL is
 *  shown, so a fast callback can never race ahead of the waiter. The URL is
 *  single-use (later callbacks get 410) and time-bound (closed on timeout),
 *  and the browser only gets its final page after the code exchange result. */
async function listenForCallback(
  timeoutMs: number,
  stateOk: (state: string) => Promise<boolean>,
  issuerCheck: IssuerCheck,
  preferredPort?: number
): Promise<CallbackListener> {
  let settle!: { resolve: (v: { code: string; state: string }) => void; reject: (e: Error) => void }
  const result = new Promise<{ code: string; state: string }>((resolve, reject) => {
    settle = { resolve, reject }
  })
  result.catch(() => {})
  let used = false
  let pendingResponse: ServerResponse | undefined
  const timer = setTimeout(
    () => settle.reject(new Error(`oauth: no authorization response within ${Math.round(timeoutMs / 1000)}s`)),
    timeoutMs
  )
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/callback") {
      res.writeHead(404).end()
      return
    }
    if (used) {
      res
        .writeHead(410, { "content-type": "text/plain; charset=utf-8" })
        .end("callback already used")
      return
    }
    void (async () => {
      const q = url.searchParams
      const error = q.get("error")
      if (error) {
        used = true
        // RFC 9207 covers error responses too: an error from another issuer
        // is reported as the mix-up it is, not as this server's denial.
        const mixUp = await issuerCheck(q.get("iss"))
        settle.reject(
          mixUp
            ? new Error(mixUp)
            : new McpOAuthAuthorizationDeniedError(error, q.get("error_description") ?? undefined)
        )
        respondWithPage(res, {
          ok: false,
          message: `authorization denied (${error}${q.get("error_description") ? `: ${q.get("error_description")}` : ""})`,
        })
        return
      }
      const code = q.get("code")
      const state = q.get("state")
      if (!code || !state || !(await stateOk(state))) {
        respondWithPage(res, { ok: false, message: "invalid authorization response" })
        return
      }
      const refusal = await issuerCheck(q.get("iss"))
      // Re-check after the async state and issuer validation: two concurrent
      // callbacks must not both be accepted.
      if (used) {
        res
          .writeHead(410, { "content-type": "text/plain; charset=utf-8" })
          .end("callback already used")
        return
      }
      used = true
      if (refusal) {
        // A response from another issuer is a mix-up attempt: end the login.
        settle.reject(new Error(refusal))
        respondWithPage(res, { ok: false, message: refusal })
        return
      }
      pendingResponse = res
      settle.resolve({ code, state })
    })()
  })
  await new Promise<void>((resolve, reject) => {
    const listen = (port: number, allowFallback: boolean): void => {
      const onError = (err: NodeJS.ErrnoException): void => {
        if (allowFallback && err.code === "EADDRINUSE") {
          listen(0, false)
          return
        }
        reject(err)
      }
      server.once("error", onError)
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onError)
        resolve()
      })
    }
    listen(preferredPort ?? 0, preferredPort !== undefined)
  })
  const port = (server.address() as AddressInfo).port
  return {
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    result,
    async complete(outcome) {
      const res = pendingResponse
      pendingResponse = undefined
      if (!res || res.destroyed) return
      const page = renderAuthReturnPage(
        outcome.ok ? { ok: true } : { ok: false, message: outcome.message }
      )
      res.writeHead(page.status, page.headers)
      await new Promise<void>(resolve => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          resolve()
        }
        res.once("close", finish)
        res.end(page.body, finish)
      })
    },
    close() {
      clearTimeout(timer)
      if (pendingResponse && !pendingResponse.destroyed) pendingResponse.destroy()
      pendingResponse = undefined
      server.close()
      server.closeAllConnections?.()
    },
  }
}

/** Discovery and revocation requests never wait longer than this. */
const METADATA_TIMEOUT_MS = 15_000

/** A fetch whose every request is aborted after `timeoutMs`. */
function boundedFetch(base: typeof fetch, timeoutMs: number): typeof fetch {
  return (input, init) => {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    return base(input, { ...init, signal })
  }
}

/** Credentials go only to an https endpoint (or a loopback one, for local servers). */
function isSafeEndpoint(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
  } catch {
    return false
  }
}

export type McpRevocationReport =
  | { status: "revoked" }
  /** Nothing to revoke remotely: no stored token, or the server publishes no
   *  `revocation_endpoint` (RFC 8414), so only the local copy can go. */
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string }

const REVOCATION_TIMEOUT_MS = 10_000

/**
 * Ask the authorization server to revoke an import's stored tokens (RFC 7009).
 * Never throws: every failure comes back as `{ status: "failed", reason }`,
 * with a reason that never carries a token, so the caller can still erase the
 * local copy and say what happened. Tokens are only sent when the stored
 * state is bound to this server's origin.
 */
export async function revokeMcpOAuthTokens(opts: {
  importId: string
  serverUrl: string
  io: McpOAuthSecretIO
  fetchFn?: typeof fetch
  timeoutMs?: number
}): Promise<McpRevocationReport> {
  const timeoutMs = opts.timeoutMs ?? REVOCATION_TIMEOUT_MS
  const fetchFn = boundedFetch(opts.fetchFn ?? fetch, timeoutMs)
  try {
    const raw = await opts.io.read(mcpOAuthRef(opts.importId))
    if (!raw) return { status: "skipped", reason: "no stored login" }
    let state: McpOAuthState
    try {
      state = JSON.parse(raw) as McpOAuthState
    } catch {
      return { status: "skipped", reason: "stored login is unreadable" }
    }
    if (state?.serverOrigin !== new URL(opts.serverUrl).origin) {
      return { status: "skipped", reason: "stored login belongs to another server" }
    }
    const access = state.tokens?.access_token
    const refresh = state.tokens?.refresh_token
    if (!access && !refresh) return { status: "skipped", reason: "no stored token" }
    const info = await discoverOAuthServerInfo(opts.serverUrl, { fetchFn })
    const meta = info.authorizationServerMetadata as
      | { revocation_endpoint?: unknown; token_endpoint_auth_methods_supported?: unknown }
      | undefined
    if (!meta) {
      return { status: "failed", reason: "could not read the server's metadata (unreachable or invalid)" }
    }
    const endpoint = meta.revocation_endpoint
    if (typeof endpoint !== "string") {
      return { status: "skipped", reason: "the server publishes no revocation endpoint" }
    }
    if (!isSafeEndpoint(endpoint)) {
      return { status: "failed", reason: "the revocation endpoint is not an https URL" }
    }
    // The stored own client authenticates the request, but only for the exact
    // server and authorization server it was made for, and the same client id.
    const ownRaw = await readStoredClient(opts.io, opts.importId).catch(() => undefined)
    const own =
      ownRaw &&
      exactUrl(ownRaw.serverUrl) === exactUrl(opts.serverUrl) &&
      exactUrl(ownRaw.authorizationServer) === exactUrl(String(info.authorizationServerUrl)) &&
      (!state.clientInformation || state.clientInformation.client_id === ownRaw.clientId)
        ? ownRaw
        : undefined
    const clientId = state.clientInformation?.client_id ?? own?.clientId
    const clientSecret =
      (state.clientInformation as { client_secret?: string } | undefined)?.client_secret ??
      own?.clientSecret
    const registered = (state.clientInformation as { token_endpoint_auth_method?: string } | undefined)
      ?.token_endpoint_auth_method
    const supported = Array.isArray(meta.token_endpoint_auth_methods_supported)
      ? (meta.token_endpoint_auth_methods_supported as string[])
      : undefined
    const basic =
      registered === "client_secret_basic" ||
      (registered === undefined && (supported === undefined || supported.includes("client_secret_basic")))
    // The refresh token first: revoking it ends the grant; the access token
    // is then revoked on its own for servers that treat them separately.
    const targets: Array<[string, "refresh_token" | "access_token"]> = []
    if (refresh) targets.push([refresh, "refresh_token"])
    if (access) targets.push([access, "access_token"])
    const failures: string[] = []
    for (const [token, hint] of targets) {
      const form = new URLSearchParams({ token, token_type_hint: hint })
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
      }
      if (clientId && clientSecret && basic) {
        // RFC 6749 §2.3.1: HTTP Basic is the default confidential-client method.
        headers.authorization = `Basic ${Buffer.from(
          `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
        ).toString("base64")}`
      } else {
        if (clientId) form.set("client_id", clientId)
        if (clientSecret) form.set("client_secret", clientSecret)
      }
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers,
          body: form,
        })
        // RFC 7009 §2.2: 200 also covers an already-invalid token.
        if (!res.ok) failures.push(`${hint}: the server answered ${res.status}`)
      } catch (error) {
        failures.push(`${hint}: ${error instanceof Error ? error.name : "request failed"}`)
      }
    }
    return failures.length > 0
      ? { status: "failed", reason: failures.join("; ") }
      : { status: "revoked" }
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof Error ? error.message.slice(0, 200) : "revocation failed",
    }
  }
}
