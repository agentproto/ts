/**
 * The site family on top of `@agentproto/provider-kit` — one provider slug,
 * whose endpoint and credential both live in the machine's configuration
 * (contract §4). No URL and no key is written into this file.
 *
 * What the family owns is the same glue the tunnel family uses: the catalog,
 * the creds store under `<agentproto home>/site-creds/` (0600), the setup
 * ledger, and the `list_site_adapters` / `setup_site_provider` tools. What
 * this module adds is the bearer the verbs use, in three shapes, in this
 * order:
 *
 *   1. `sessionFrom: "tunnel:<slug>"` — REUSE the OIDC session the tunnel
 *      provider's device login already wrote (owner-only JSON under
 *      `tunnel-sessions/`), refreshed here when it expires. This is the path
 *      for a hosted service that checks a signed token: no new key exists,
 *      and the token is the person's, not a machine-wide secret. The reused
 *      session is only accepted when its issuer and client id are the ones
 *      this provider expects (`oidcIssuer` + `oidcClientId`), so a session
 *      minted for something else can never be spent here.
 *   2. `apiKey` — a service that takes a plain key. Generic, and never the
 *      only way in.
 *   3. `oidcIssuer` + `oidcClientId` alone — this provider's own device
 *      login, when one writes its session.
 *
 * Security: `SiteAdapterInfo` carries no credential value and no base URL —
 * the listing says which auth mode is configured, never what it is. The setup
 * result never echoes a field.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { existsSync } from "node:fs"
import { join } from "node:path"

import {
  makeCredsStore,
  makeProviderFamily,
  makeSetupLedger,
  type AdapterCatalog,
  type CredsStore,
  type FamilyHandle,
  type ProviderFamily,
  type SetupField,
  type SetupLedger,
} from "@agentproto/provider-kit"

import { agentprotoHome } from "../agentproto-home.js"
import { fileSessionStore } from "../remote-providers/cloudflare-provisioned.js"
import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import { OidcDeviceClient, OidcError } from "../remote-providers/oidc-device.js"
import { platformFetch } from "./client.js"
import { SiteError } from "./types.js"

/** Creds-store / ledger family key → `<agentproto home>/site-creds/`. */
export const SITE_FAMILY = "site"

/** The one provider slug this lot ships, and the one the verbs resolve. */
export const SITE_PROVIDER_SLUG = "sites-http"

/** Where a reused tunnel session lives, relative to the agentproto home. */
const TUNNEL_SESSIONS_DIR = "tunnel-sessions"

/** How the bearer is obtained. Named, so a 401 can say what to check. */
export type SiteAuthMode = "sessionFrom" | "apiKey" | "oidc" | "none"

/**
 * Stored configuration of a site provider. `baseUrl` is the service's root;
 * the bearable sources are `sessionFrom`, `apiKey` and the OIDC pair.
 */
export interface SiteProviderConfig {
  baseUrl: string
  /** `tunnel:<slug>`: reuse that tunnel provider's stored OIDC session. */
  sessionFrom?: string
  apiKey?: string
  oidcIssuer?: string
  oidcClientId?: string
  /** Audiences accepted in a token; defaults to `oidcClientId` when unset. */
  oidcAudience?: string
  oidcScopes?: string
}

/** What `list_site_adapters` may say about a provider. Never a value. */
export interface SiteAdapterInfo {
  authMode: SiteAuthMode
  configured: boolean
}

/** A resolved site provider: its configuration and a bearer on demand. */
export interface SiteProviderHandle extends FamilyHandle {
  readonly config: SiteProviderConfig | null
  readonly setupFields: readonly SetupField[]
  readonly authMode: SiteAuthMode
  /** One line naming the configured auth mode, for a 401. Never a value. */
  authHint(): string
  /** The bearer for the next call. Throws `unauthenticated` when there is none. */
  token(): Promise<string>
}

export const SITE_CATALOG: AdapterCatalog = [
  {
    slug: SITE_PROVIDER_SLUG,
    name: "HTTP hosting service",
    description:
      "A hosting service exposing the site contract: publish a package, read one site, stop one site. Endpoint and credential come from its setup.",
    packageName: "@agentproto/runtime",
    hint: "http · sites",
  },
]

export const SITE_SETUP_FIELDS: readonly SetupField[] = [
  {
    name: "baseUrl",
    description:
      "Root of the hosting service, e.g. https://host.example.com. The verbs call /v1/sites under it.",
    required: true,
    sensitive: false,
  },
  {
    name: "sessionFrom",
    description:
      'Reuse an existing sign-in instead of a key: "tunnel:<slug>" reads the OIDC session a tunnel provider\'s device login already wrote under tunnel-sessions/<slug>.json, and this provider refreshes it when it expires. Needs `oidcIssuer` and `oidcClientId` so the reused session can be checked before it is spent.',
    required: false,
    sensitive: false,
  },
  {
    name: "apiKey",
    description:
      "Key sent as `Authorization: Bearer`, for a service that accepts a plain key. Leave it out to reuse a session (`sessionFrom`) instead.",
    required: false,
    sensitive: true,
  },
  {
    name: "oidcIssuer",
    description:
      "OIDC issuer this provider expects. With `sessionFrom`, the reused session must have been issued by it, or the call is refused. With `oidcClientId` alone, this provider runs its own device login.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcClientId",
    description:
      "Public (native) OIDC client id this provider expects — not a secret. With `sessionFrom`, the reused session must be for it.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcAudience",
    description:
      "Audience(s) a token must carry, space- or comma-separated, when the service checks an audience that differs from `oidcClientId`. Optional: leave it out and `oidcClientId` is the expected audience.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcScopes",
    description:
      'Optional space-separated scopes for a device login (default "openid profile email offline_access").',
    required: false,
    sensitive: false,
  },
]

export interface SiteFamilyDeps {
  /** Creds store override (tests). Default: `site-creds/` under the agentproto home. */
  credsStore?: CredsStore<Record<string, string>>
  ledger?: SetupLedger
  home?: string
  /** Fetch used by the OIDC device client. */
  fetch?: FetchLike
  /** OIDC sleep seam (tests). */
  sleep?: (ms: number) => Promise<void>
}

function homeOf(deps: SiteFamilyDeps): string {
  return deps.home ?? agentprotoHome()
}

/** Device clients outlive handles (handles are rebuilt per call). */
const deviceClients = new Map<string, OidcDeviceClient>()

function parseConfig(creds: Record<string, string> | null | undefined): SiteProviderConfig | null {
  const baseUrl = creds?.baseUrl?.trim().replace(/\/+$/, "")
  if (!baseUrl) return null
  return {
    baseUrl,
    ...(creds?.sessionFrom ? { sessionFrom: creds.sessionFrom.trim() } : {}),
    ...(creds?.apiKey ? { apiKey: creds.apiKey } : {}),
    ...(creds?.oidcIssuer ? { oidcIssuer: creds.oidcIssuer.trim().replace(/\/+$/, "") } : {}),
    ...(creds?.oidcClientId ? { oidcClientId: creds.oidcClientId } : {}),
    ...(creds?.oidcAudience ? { oidcAudience: creds.oidcAudience.trim() } : {}),
    ...(creds?.oidcScopes ? { oidcScopes: creds.oidcScopes } : {}),
  }
}

function authModeOf(config: SiteProviderConfig | null): SiteAuthMode {
  if (!config) return "none"
  if (config.sessionFrom) return "sessionFrom"
  if (config.apiKey) return "apiKey"
  if (config.oidcIssuer && config.oidcClientId) return "oidc"
  return "none"
}

function authHintOf(config: SiteProviderConfig | null): string {
  const mode = authModeOf(config)
  switch (mode) {
    case "sessionFrom":
      return `sessionFrom ${config!.sessionFrom} (issuer and client id as configured)`
    case "apiKey":
      return "a stored apiKey"
    case "oidc":
      return "this provider's own OIDC session"
    default:
      return "no credential at all"
  }
}

/** A URL the bearer may travel on: https, or a loopback address. */
function assertUsableUrl(value: string, field: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${field} must be an absolute URL`)
  }
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
  if (url.protocol !== "https:" && !loopback) {
    throw new Error(`${field} must use https (a bearer travels on it)`)
  }
}

/** `tunnel:<slug>`, or a refusal naming the shape it wanted. */
function tunnelSlugOf(sessionFrom: string): string {
  const match = /^tunnel:([a-z0-9][a-z0-9-]*)$/.exec(sessionFrom)
  if (!match) {
    throw new SiteError(
      "site_not_configured",
      '`sessionFrom` must be "tunnel:<slug>" naming the tunnel provider whose session is reused',
    )
  }
  return match[1]!
}

/**
 * The claims a token states about itself, read without any signature check.
 * `undefined` when the value is opaque rather than a signed token. This is
 * enough to refuse a wrong sign-in by name before it costs anything; the
 * service remains the only side that decides whether a token is genuine.
 */
export function tokenClaims(
  token: string,
): { iss?: string; aud: string[]; exp?: number } | undefined {
  const payload = token.split(".")[1]
  if (!payload) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      iss?: unknown
      aud?: unknown
      exp?: unknown
    }
    const aud =
      typeof parsed.aud === "string"
        ? [parsed.aud]
        : Array.isArray(parsed.aud)
          ? parsed.aud.filter((value): value is string => typeof value === "string")
          : []
    return {
      ...(typeof parsed.iss === "string" ? { iss: parsed.iss } : {}),
      aud,
      ...(typeof parsed.exp === "number" ? { exp: parsed.exp } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * The audiences a token may carry: `oidcAudience` when set, the client id
 * otherwise. Never a constant — a public package cannot name anyone's issuer
 * or audience.
 */
function expectedAudiences(config: SiteProviderConfig | null): string[] {
  const raw = config?.oidcAudience ?? config?.oidcClientId
  if (!raw) return []
  return raw
    .split(/[,\s]+/)
    .map(value => value.trim())
    .filter(value => value !== "")
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

function makeHandle(creds: Record<string, string> | null, deps: SiteFamilyDeps): SiteProviderHandle {
  const config = parseConfig(creds)
  const authMode = authModeOf(config)

  /** A device client over one session file, so an expired token refreshes itself. */
  const deviceClient = (sessionPath: string): OidcDeviceClient => {
    if (!config?.oidcIssuer || !config.oidcClientId) {
      throw new SiteError(
        "unauthenticated",
        "this site provider has no expected issuer: set `oidcIssuer` and `oidcClientId` with setup_site_provider",
      )
    }
    const key = `${config.oidcIssuer}|${config.oidcClientId}|${sessionPath}`
    const cached = deviceClients.get(key)
    if (cached) return cached
    const client = new OidcDeviceClient({
      config: {
        issuer: config.oidcIssuer,
        clientId: config.oidcClientId,
        ...(config.oidcScopes ? { scopes: config.oidcScopes } : {}),
      },
      store: fileSessionStore(sessionPath),
      fetch: deps.fetch ?? platformFetch,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    })
    deviceClients.set(key, client)
    return client
  }

  /**
   * Reads the token's OWN claims — no signature check — and refuses by naming
   * which one is wrong. This runs before a card is spent: a 401 alone at the
   * first real attempt would be undebuggable, and it would have burned a
   * person's approval. The expected issuer and audiences come from this
   * provider's configuration; none of them is written into this file.
   */
  const assertTokenForProvider = (token: string, where: string): void => {
    const claims = tokenClaims(token)
    if (!claims) {
      throw new SiteError(
        "unauthenticated",
        `the value at ${where} is not a readable signed token, so its issuer and audience cannot be checked before spending an approval: store a signed token there, or configure \`apiKey\` instead`,
      )
    }
    if (claims.exp !== undefined && claims.exp * 1000 <= Date.now()) {
      throw new SiteError(
        "unauthenticated",
        `the token at ${where} expired at ${new Date(claims.exp * 1000).toISOString()} and was not renewed: run that provider's device login again`,
      )
    }
    const expectedIssuer = config?.oidcIssuer
    if (expectedIssuer) {
      if (claims.iss === undefined) {
        throw new SiteError(
          "unauthenticated",
          `the token at ${where} names no issuer; this provider expects iss ${expectedIssuer}`,
        )
      }
      if (withoutTrailingSlash(claims.iss) !== withoutTrailingSlash(expectedIssuer)) {
        throw new SiteError(
          "unauthenticated",
          `the token at ${where} was issued by iss ${claims.iss}, but this provider expects iss ${expectedIssuer}: align \`oidcIssuer\` with that session, or reuse another one`,
        )
      }
    }
    const expected = expectedAudiences(config)
    if (expected.length === 0) return
    if (claims.aud.length === 0) {
      throw new SiteError(
        "unauthenticated",
        `the token at ${where} carries no audience; this provider expects aud to contain ${expected.join(" or ")}`,
      )
    }
    if (!claims.aud.some(value => expected.includes(value))) {
      throw new SiteError(
        "unauthenticated",
        `the token at ${where} carries aud ${claims.aud.join(", ")}, which contains none of the audiences this provider expects (${expected.join(" or ")}). Either the service must accept one of them as an audience for this client — a setting on the service side, not here — or this provider needs an \`apiKey\`: neither is a code change`,
      )
    }
  }

  /** A session file this provider may spend, or a refusal naming it. */
  const sessionFile = (sessionPath: string, providerOf: string, label: string): void => {
    if (!existsSync(sessionPath)) {
      throw new SiteError(
        "unauthenticated",
        `no session to reuse for ${providerOf}: nothing is stored at ${label} under the agentproto home. Run that provider's device login (it writes that file), or configure another \`sessionFrom\``,
      )
    }
  }

  const renewFailure = (err: unknown, label: string, providerOf: string): never => {
    if (err instanceof OidcError) {
      throw new SiteError(
        "unauthenticated",
        `the session ${label} could not be renewed (${err.message}): run ${providerOf} device login again, or configure another credential`,
      )
    }
    throw err
  }

  /** The reused tunnel session, checked against what this provider expects. */
  const reusedSessionToken = async (): Promise<string> => {
    const slug = tunnelSlugOf(config!.sessionFrom!)
    const providerOf = JSON.stringify(config!.sessionFrom)
    const sessionPath = join(homeOf(deps), TUNNEL_SESSIONS_DIR, `${slug}.json`)
    // Messages name the session the way a person reads it, not by its full
    // path on this machine: a path in an error says more than it needs to.
    const label = join(TUNNEL_SESSIONS_DIR, `${slug}.json`)
    sessionFile(sessionPath, providerOf, label)
    let token: string
    try {
      token = await deviceClient(sessionPath).accessToken()
    } catch (err) {
      return renewFailure(err, label, providerOf)
    }
    assertTokenForProvider(token, label)
    return token
  }

  return {
    slug: SITE_PROVIDER_SLUG,
    name: "HTTP hosting service",
    version: "1",
    description: SITE_CATALOG[0]!.description,
    requiresSetup: true,
    authRequired: true,
    config,
    authMode,
    setupFields: SITE_SETUP_FIELDS,
    authHint: () => authHintOf(config),
    validateSetup(fields) {
      if (fields.baseUrl) assertUsableUrl(fields.baseUrl, "baseUrl")
      if (fields.oidcIssuer) assertUsableUrl(fields.oidcIssuer, "oidcIssuer")
      const pick = (name: string): string | undefined => fields[name] ?? creds?.[name]
      const sessionFrom = pick("sessionFrom")
      const key = pick("apiKey")
      const issuer = pick("oidcIssuer")
      const clientId = pick("oidcClientId")
      if (sessionFrom !== undefined && !/^tunnel:[a-z0-9][a-z0-9-]*$/.test(sessionFrom)) {
        throw new Error('`sessionFrom` must be "tunnel:<slug>"')
      }
      if (sessionFrom !== undefined && (!issuer || !clientId)) {
        throw new Error(
          "`sessionFrom` needs `oidcIssuer` and `oidcClientId`: without them the reused session cannot be checked before it is spent",
        )
      }
      if (sessionFrom === undefined && !key && (!issuer || !clientId)) {
        throw new Error(
          "set one credential: `sessionFrom` (with `oidcIssuer` and `oidcClientId`), `apiKey`, or both `oidcIssuer` and `oidcClientId`",
        )
      }
    },
    async check() {
      return config !== null
    },
    async token() {
      if (!config) {
        throw new SiteError(
          "site_not_configured",
          "no site provider is configured; run setup_site_provider with `baseUrl` and a credential",
        )
      }
      if (config.sessionFrom) return await reusedSessionToken()
      if (config.apiKey) return config.apiKey
      if (config.oidcIssuer && config.oidcClientId) {
        const label = join("site-sessions", `${SITE_PROVIDER_SLUG}.json`)
        const sessionPath = join(homeOf(deps), label)
        sessionFile(sessionPath, "this site provider", label)
        let token: string
        try {
          token = await deviceClient(sessionPath).accessToken()
        } catch (err) {
          return renewFailure(err, label, "this site provider's")
        }
        assertTokenForProvider(token, label)
        return token
      }
      throw new SiteError(
        "unauthenticated",
        "the site provider has no credential: set `sessionFrom` or `apiKey` with setup_site_provider",
      )
    },
  }
}

function toInfo(handle: SiteProviderHandle): SiteAdapterInfo {
  return { authMode: handle.authMode, configured: handle.config !== null }
}

/** Hides stored creds so a corrupt file cannot hide a provider from setup. */
function withoutStoredCreds(
  store: CredsStore<Record<string, string>>,
): CredsStore<Record<string, string>> {
  return { ...store, read: async () => null }
}

export function siteProviderFamily(deps: SiteFamilyDeps = {}): ProviderFamily<SiteProviderHandle, SiteAdapterInfo> {
  const credsStore =
    deps.credsStore ??
    makeCredsStore<Record<string, string>>({ family: SITE_FAMILY, ...(deps.home ? { home: deps.home } : {}) })
  return makeProviderFamily<SiteProviderHandle, SiteAdapterInfo>({
    family: SITE_FAMILY,
    catalog: SITE_CATALOG,
    toInfo,
    builtins: {
      [SITE_PROVIDER_SLUG]: creds => makeHandle(creds, deps),
    },
    credsStore,
    ledger: deps.ledger ?? makeSetupLedger(deps.home ? { home: deps.home } : {}),
  })
}

/**
 * The provider the three verbs use. Throws `site_not_configured` when the
 * machine has no `baseUrl` stored, so a caller is told to set it up rather
 * than told about a host it cannot reach.
 */
export async function resolveSiteProvider(
  deps: SiteFamilyDeps = {},
): Promise<SiteProviderHandle> {
  const handle = await siteProviderFamily(deps).resolve(SITE_PROVIDER_SLUG)
  if (!handle?.config) {
    throw new SiteError(
      "site_not_configured",
      "no site provider is configured on this machine; run setup_site_provider with `baseUrl` and a credential",
    )
  }
  // A stored credentials file can predate the check the setup tool runs, so the
  // endpoint is re-checked here: a bearer only ever travels on https, or on a
  // loopback address during a local test.
  try {
    assertUsableUrl(handle.config.baseUrl, "baseUrl")
  } catch (err) {
    throw new SiteError(
      "site_not_configured",
      err instanceof Error ? err.message : String(err),
    )
  }
  return handle
}

export interface RegisterSiteAdapterToolsOptions extends SiteFamilyDeps {}

/**
 * `list_site_adapters` and `setup_site_provider`, on the kit's own plumbing.
 * Fields are stored 0600 and never echoed back.
 */
export async function registerSiteAdapterTools(
  server: McpServer,
  opts: RegisterSiteAdapterToolsOptions = {},
): Promise<void> {
  const credsStore =
    opts.credsStore ??
    makeCredsStore<Record<string, string>>({ family: SITE_FAMILY, ...(opts.home ? { home: opts.home } : {}) })
  const ledger = opts.ledger ?? makeSetupLedger(opts.home ? { home: opts.home } : {})

  await siteProviderFamily({ ...opts, credsStore, ledger }).registerTools(server, {
    list: {
      name: "list_site_adapters",
      description:
        "List the hosting providers this daemon can publish to, with their status " +
        "(supported/available/ready) and which auth mode is configured " +
        "(sessionFrom, apiKey, oidc or none). No credential and no base URL is ever " +
        "returned. Use `setup_site_provider` to configure one.",
    },
  })

  // The setup schema resolves with creds hidden, as the tunnel family does:
  // a corrupt stored file must not hide a provider from setup.
  await siteProviderFamily({ ...opts, credsStore: withoutStoredCreds(credsStore), ledger }).registerTools(
    server,
    {
      setup: {
        name: "setup_site_provider",
        description:
          "Configure the hosting service this daemon publishes to. `baseUrl` is its " +
          "root (https, or loopback). The bearer comes from one of: `sessionFrom` " +
          "(\"tunnel:<slug>\", reusing a tunnel provider's OIDC session, with " +
          "`oidcIssuer` + `oidcClientId` saying what that session must be), `apiKey`, " +
          "or this provider's own device login (`oidcIssuer` + `oidcClientId`). " +
          "`oidcAudience` names the audience a token must carry when it differs from " +
          "`oidcClientId`. The token's issuer, audience and expiry are checked before " +
          "an approval is spent, so a wrong sign-in costs nothing. " +
          "Fields are stored owner-only (0600) and never echoed back.",
      },
    },
  )
}
