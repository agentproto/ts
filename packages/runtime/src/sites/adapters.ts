/**
 * The site family on top of `@agentproto/provider-kit` — one provider slug,
 * whose endpoint and credential both live in the machine's configuration
 * (contract §4, §11-A.6). No URL and no key is written into this file.
 *
 * What the family owns is the same glue the tunnel family uses: the catalog,
 * the creds store under `<agentproto home>/site-creds/` (0600), the setup
 * ledger, and the `list_site_adapters` / `setup_site_provider` tools. What
 * this module adds is the one thing a site provider has that a tunnel
 * provider does not: a resolved bearer the verbs can use, either a stored
 * key or the access token of an OIDC device login.
 *
 * Security: `SiteAdapterInfo` carries no credential value and no base URL —
 * the listing says which auth mode is configured, never what it is. The
 * setup result never echoes a field.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  makeCredsStore,
  makeProviderFamily,
  makeSetupLedger,
  type AdapterCatalog,
  type AdapterHandle,
  type CredsStore,
  type ProviderFamily,
  type SetupField,
  type SetupLedger,
} from "@agentproto/provider-kit"

import { agentprotoHome } from "../agentproto-home.js"
import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import {
  OidcDeviceClient,
  OidcError,
  type OidcSession,
  type OidcSessionStore,
} from "../remote-providers/oidc-device.js"
import { platformFetch } from "./client.js"
import { SiteError } from "./types.js"

/** Creds-store / ledger family key → `<agentproto home>/site-creds/`. */
export const SITE_FAMILY = "site"

/** The one provider slug this lot ships, and the one the verbs resolve. */
export const SITE_PROVIDER_SLUG = "sites-http"

/**
 * Stored configuration of a site provider. `baseUrl` is the service's root;
 * `apiKey` and the OIDC triple are two ways to obtain the bearer, and a
 * stored key wins when both are present.
 */
export interface SiteProviderConfig {
  baseUrl: string
  apiKey?: string
  oidcIssuer?: string
  oidcClientId?: string
  oidcScopes?: string
}

/** What `list_site_adapters` may say about a provider. Never a value. */
export interface SiteAdapterInfo {
  authMode: "apiKey" | "oidc" | "none"
  configured: boolean
}

/** A resolved site provider: its configuration and a bearer on demand. */
export interface SiteProviderHandle extends AdapterHandle {
  readonly config: SiteProviderConfig | null
  readonly setupFields: readonly SetupField[]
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
    name: "apiKey",
    description:
      "Key of the person this daemon publishes for, sent as `Authorization: Bearer`. Leave it out to use an OIDC device login instead.",
    required: false,
    sensitive: true,
  },
  {
    name: "oidcIssuer",
    description:
      "OIDC issuer of the hosting service (Device Code grant). Only needed when `apiKey` is absent.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcClientId",
    description:
      "Public (native) OIDC client id for the device login — not a secret. Only needed when `apiKey` is absent.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcScopes",
    description:
      'Optional space-separated scopes for the device login (default "openid profile email offline_access").',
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
}

function homeOf(deps: SiteFamilyDeps): string {
  return deps.home ?? agentprotoHome()
}

/** Owner-only JSON file holding one provider slug's OIDC session. */
function sessionStore(path: string): OidcSessionStore {
  return {
    async read() {
      try {
        return JSON.parse(await readFile(path, "utf8")) as OidcSession
      } catch {
        return null
      }
    },
    async write(session) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, JSON.stringify(session), { mode: 0o600 })
      await chmod(path, 0o600).catch(() => {})
    },
    async clear() {
      await rm(path, { force: true })
    },
  }
}

/** Device clients outlive handles (handles are rebuilt per call). */
const deviceClients = new Map<string, OidcDeviceClient>()

function parseConfig(creds: Record<string, string> | null | undefined): SiteProviderConfig | null {
  const baseUrl = creds?.baseUrl?.trim().replace(/\/+$/, "")
  if (!baseUrl) return null
  return {
    baseUrl,
    ...(creds?.apiKey ? { apiKey: creds.apiKey } : {}),
    ...(creds?.oidcIssuer ? { oidcIssuer: creds.oidcIssuer.trim().replace(/\/+$/, "") } : {}),
    ...(creds?.oidcClientId ? { oidcClientId: creds.oidcClientId } : {}),
    ...(creds?.oidcScopes ? { oidcScopes: creds.oidcScopes } : {}),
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

function makeHandle(creds: Record<string, string> | null, deps: SiteFamilyDeps): SiteProviderHandle {
  const config = parseConfig(creds)
  const oidc = (): OidcDeviceClient => {
    if (!config?.oidcIssuer || !config.oidcClientId) {
      throw new SiteError(
        "unauthenticated",
        "this site provider has no OIDC login configured; set `oidcIssuer` and `oidcClientId` with setup_site_provider",
      )
    }
    const path = join(homeOf(deps), "site-sessions", `${SITE_PROVIDER_SLUG}.json`)
    const key = `${config.oidcIssuer}|${config.oidcClientId}|${path}`
    const cached = deviceClients.get(key)
    if (cached) return cached
    const client = new OidcDeviceClient({
      config: {
        issuer: config.oidcIssuer,
        clientId: config.oidcClientId,
        ...(config.oidcScopes ? { scopes: config.oidcScopes } : {}),
      },
      store: sessionStore(path),
      fetch: deps.fetch ?? platformFetch,
    })
    deviceClients.set(key, client)
    return client
  }

  return {
    slug: SITE_PROVIDER_SLUG,
    name: "HTTP hosting service",
    version: "1",
    description: SITE_CATALOG[0]!.description,
    requiresSetup: true,
    authRequired: true,
    config,
    setupFields: SITE_SETUP_FIELDS,
    validateSetup(fields) {
      if (fields.baseUrl) assertUsableUrl(fields.baseUrl, "baseUrl")
      if (fields.oidcIssuer) assertUsableUrl(fields.oidcIssuer, "oidcIssuer")
      const key = fields.apiKey ?? (creds?.apiKey)
      const issuer = fields.oidcIssuer ?? (creds?.oidcIssuer)
      const clientId = fields.oidcClientId ?? (creds?.oidcClientId)
      if (!key && (!issuer || !clientId)) {
        throw new Error("either `apiKey` or both `oidcIssuer` and `oidcClientId` must be set")
      }
    },
    async check() {
      return config !== null
    },
    async token() {
      if (!config) {
        throw new SiteError(
          "site_not_configured",
          `no site provider is configured; run setup_site_provider with \`baseUrl\` and a credential`,
        )
      }
      if (config.apiKey) return config.apiKey
      try {
        return await oidc().accessToken()
      } catch (err) {
        if (err instanceof OidcError) {
          throw new SiteError(
            "unauthenticated",
            "this daemon has no valid OIDC session for the site provider; sign in again where the provider's device login is run",
          )
        }
        throw err
      }
    },
  }
}

function toInfo(handle: SiteProviderHandle): SiteAdapterInfo {
  return {
    authMode: handle.config?.apiKey ? "apiKey" : handle.config?.oidcIssuer ? "oidc" : "none",
    configured: handle.config !== null,
  }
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
        "(apiKey, oidc or none). No credential and no base URL is ever returned. " +
        "Use `setup_site_provider` to configure one.",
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
          "root (https, or loopback); the bearer is either `apiKey` or an OIDC device " +
          "login (`oidcIssuer` + `oidcClientId`, optional `oidcScopes`). Fields are " +
          "stored owner-only (0600) and never echoed back.",
      },
    },
  )
}
