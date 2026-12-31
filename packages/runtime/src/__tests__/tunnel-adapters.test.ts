import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmodSync, mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { makeSetupLedger } from "@agentproto/provider-kit"
import {
  TUNNEL_CATALOG,
  TUNNEL_FAMILY,
  makeTunnelCredsStore,
  makeTunnelLister,
  registerTunnelAdapterTools,
  toTunnelInfo,
  type TunnelAdapterInfo,
  type TunnelNamedCreds,
  type TunnelProviderCreds,
} from "../tunnels/adapters.js"
import type { AdapterEntry } from "@agentproto/provider-kit"
import { runWithProof } from "../operator-proof/context.js"
import { quickTunnelProvider } from "../remote-providers/quick.js"
import { namedTunnelProvider } from "../remote-providers/named.js"
import {
  ngrokTunnelProvider,
  NGROK_SLUG,
  type TunnelNgrokCreds,
} from "../remote-providers/ngrok.js"

// ── fake McpServer that captures registered tools ──────────────────────────────

interface Registered {
  name: string
  description: string
  shape: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<{
    content: { type: "text"; text: string }[]
    isError?: boolean
  }>
}

function fakeServer(): { server: McpServer; tools: Registered[] } {
  const tools: Registered[] = []
  const server = {
    tool: (
      name: string,
      description: string,
      shape: Record<string, unknown>,
      handler: Registered["handler"],
    ) => {
      tools.push({ name, description, shape, handler })
    },
  } as unknown as McpServer
  return { server, tools }
}

// Stored as a plain string map (the generic creds-store shape). Still a valid
// named-tunnel cred set — TunnelNamedCreds is a typed view over the same keys.
const SECRET_CREDS: Record<string, string> = {
  hostname: "agent.example.com",
  tunnelId: "11111111-2222-3333-4444-555555555555",
  credentialsFile: "/super/secret/path.json",
}

// ── fixtures ───────────────────────────────────────────────────────────────────

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tunnel-adapters-"))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

// ── catalog / lister status integration ─────────────────────────────────────────

describe("tunnel catalog + lister", () => {
  it("classifies quick as ready, named as available (no creds), ngrok as available", async () => {
    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const lister = makeTunnelLister({ credsStore, ledger })

    const entries = await lister()
    // All catalog entries present, in catalog order.
    expect(entries.map(e => e.slug)).toEqual([
      "cloudflare-quick",
      "cloudflare-named",
      "cloudflare-managed",
      "cloudflare-provisioned",
      "ngrok",
      "cloudflare-token",
    ])

    const quick = entries[0]!
    expect(quick.status).toBe("ready") // requiresSetup:false → ready
    expect(quick.version).toBe("builtin")
    expect(quick.info?.capabilities.requiresAuth).toBe(false)
    expect(quick.info?.capabilities.stableUrl).toBe(false)

    const named = entries[1]!
    expect(named.status).toBe("available") // requiresSetup + no creds
    expect(named.info?.capabilities.requiresAuth).toBe(true)
    expect(named.info?.capabilities.stableUrl).toBe(true)

    const managed = entries[2]!
    expect(managed.slug).toBe("cloudflare-managed")
    expect(managed.status).toBe("available") // requiresSetup + no creds
    expect(managed.info?.capabilities.hasApi).toBe(true)
    expect(managed.info?.capabilities.stableUrl).toBe(true)

    const ngrok = entries[4]!
    expect(ngrok.status).toBe("available") // requiresSetup + no creds
    expect(ngrok.info?.capabilities.requiresAuth).toBe(true)
    expect(ngrok.info?.capabilities.hasApi).toBe(true)
    expect(ngrok.info?.capabilities.autostart).toBe(true)
    // stableUrl is false when no domain is configured (factory with no cfg).
    // When a domain IS configured, the instance-level override kicks in.
  })

  it("promotes named to ready once creds are stored", async () => {
    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    await credsStore.write("cloudflare-named", SECRET_CREDS)

    const lister = makeTunnelLister({ credsStore, ledger })
    const entries = await lister()
    const named = entries.find(e => e.slug === "cloudflare-named")!
    expect(named.status).toBe("ready")
  })

  it("never leaks cred values into the listed entries (toInfo is capabilities-only)", async () => {
    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    await credsStore.write("cloudflare-named", SECRET_CREDS)

    const lister = makeTunnelLister({ credsStore, ledger })
    const entries = await lister()
    const blob = JSON.stringify(entries)
    expect(blob).not.toContain(SECRET_CREDS.tunnelId)
    expect(blob).not.toContain(SECRET_CREDS.hostname)
    expect(blob).not.toContain(SECRET_CREDS.credentialsFile)
  })

  it("toTunnelInfo carries only the capability set", () => {
    const info: TunnelAdapterInfo = toTunnelInfo(quickTunnelProvider())
    expect(Object.keys(info)).toEqual(["capabilities"])
  })

  it("providers satisfy the adapter-kit handle (slug/requiresSetup/check)", async () => {
    const quick = quickTunnelProvider()
    expect(quick.slug).toBe("cloudflare-quick")
    expect(quick.requiresSetup).toBe(false)
    expect(typeof quick.check).toBe("function")

    const named = namedTunnelProvider({ hostname: "h", tunnelId: "t" })
    expect(named.slug).toBe("cloudflare-named")
    expect(named.requiresSetup).toBe(true)
    // RemoteProvider lifecycle still intact (registry path).
    expect(named.id).toBe("named")
    expect(typeof named.start).toBe("function")
    expect(typeof named.stop).toBe("function")
  })
})

// ── list_tunnel_adapters tool ────────────────────────────────────────────────────

describe("list_tunnel_adapters tool", () => {
  it("registers a parameterless tool returning the status-classified catalog", async () => {
    const { server, tools } = fakeServer()
    await registerTunnelAdapterTools(server, { home })

    const listTool = tools.find(t => t.name === "list_tunnel_adapters")!
    expect(listTool).toBeTruthy()
    expect(listTool.shape).toEqual({})

    const res = await listTool.handler({})
    expect(res.isError).toBeFalsy()
    const entries = JSON.parse(
      res.content[0]!.text,
    ) as AdapterEntry<TunnelAdapterInfo>[]
    expect(entries).toHaveLength(6)
    expect(entries.map(e => e.slug).sort()).toEqual([
      "cloudflare-managed",
      "cloudflare-named",
      "cloudflare-provisioned",
      "cloudflare-quick",
      "cloudflare-token",
      "ngrok",
    ])
    for (const e of entries) {
      expect(typeof e.status).toBe("string")
      expect(e.info?.capabilities).toBeTruthy()
    }
  })
})

// ── setup_tunnel_provider tool (multi-field form) ────────────────────────────────

describe("setup_tunnel_provider tool", () => {
  async function setupTool() {
    const { server, tools } = fakeServer()
    await registerTunnelAdapterTools(server, { home })
    return tools.find(t => t.name === "setup_tunnel_provider")!
  }

  it("schema exposes hostname, tunnelId, credentialsFile, authToken, domain fields — no single 'value'", async () => {
    const tool = await setupTool()
    const shapeKeys = Object.keys(tool.shape).sort()
    expect(shapeKeys).toEqual(
      [
        "authToken",
        "connectorTokenFile",
        "credentialsFile",
        "domain",
        "hostname",
        "slug",
        "tunnelId",
        "zones",
        "zoneTokens",
        "provisionerUrl",
        "apiKey",
        "oidcIssuer",
        "oidcClientId",
        "oidcScopes",
      ].sort(),
    )
    expect(tool.shape).not.toHaveProperty("value")
    // S4: every field is optional in the shared tool schema; requiredness is
    // enforced per provider once the slug is known.
    for (const key of shapeKeys.filter(k => k !== "slug")) {
      expect((tool.shape[key] as { isOptional?: () => boolean }).isOptional?.(), key).toBe(true)
    }
  })

  it("accepts the two cloudflare-token fields alone under the owner's proof", async () => {
    const tool = await setupTool()
    const tokenFile = join(home, "connector.token")
    writeFileSync(tokenFile, "connector-token-secret-0123456789abcdef\n", { mode: 0o600 })
    chmodSync(home, 0o700)
    chmodSync(tokenFile, 0o600)
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const res = await runWithProof({ current: () => ({ kind: "operator" as const }) }, () =>
        tool.handler({ slug: "cloudflare-token", hostname: "daemon.example.test", connectorTokenFile: tokenFile }),
      )
      expect(res.isError).toBeFalsy()
      expect(JSON.parse(res.content[0]!.text)).toMatchObject({ ok: true, slug: "cloudflare-token" })
      expect(res.content[0]!.text).not.toContain("connector-token-secret")
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
    }
  })

  it("marks every cred field as sensitive in its schema annotation", async () => {
    const tool = await setupTool()
    const hostnameField = tool.shape["hostname"] as { description?: string }
    expect(hostnameField.description?.toLowerCase()).toContain("sensitive")

    const tunnelIdField = tool.shape["tunnelId"] as { description?: string }
    expect(tunnelIdField.description?.toLowerCase()).toContain("sensitive")

    const credsFileField = tool.shape["credentialsFile"] as { description?: string }
    expect(credsFileField.description?.toLowerCase()).toContain("sensitive")
  })

  it("stores creds via the kit creds store and NEVER echoes field values", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "cloudflare-named",
      hostname: SECRET_CREDS.hostname,
      tunnelId: SECRET_CREDS.tunnelId,
      credentialsFile: SECRET_CREDS.credentialsFile,
    })

    // Response shape: { ok, slug, hint } — no field values.
    expect(res.isError).toBeFalsy()
    const text = res.content[0]!.text

    // Never echo any secret value in the response.
    expect(text).not.toContain(SECRET_CREDS.tunnelId)
    expect(text).not.toContain(SECRET_CREDS.hostname)
    expect(text).not.toContain(SECRET_CREDS.credentialsFile)

    const parsed = JSON.parse(text)
    expect(parsed.ok).toBe(true)
    expect(parsed.slug).toBe("cloudflare-named")
    expect(parsed).not.toHaveProperty("value")
    expect(parsed).not.toHaveProperty("hostname")
    expect(parsed).not.toHaveProperty("tunnelId")
    expect(parsed).not.toHaveProperty("credentialsFile")

    // Creds actually persisted via the kit store, under the tunnel family.
    const credFile = join(home, `${TUNNEL_FAMILY}-creds`, "cloudflare-named.json")
    expect(existsSync(credFile)).toBe(true)
    const store = makeTunnelCredsStore(home)
    expect(await store.read("cloudflare-named")).toEqual(SECRET_CREDS)
  })

  it("flips the adapter to ready after a successful setup", async () => {
    const tool = await setupTool()
    await tool.handler({
      slug: "cloudflare-named",
      hostname: SECRET_CREDS.hostname,
      tunnelId: SECRET_CREDS.tunnelId,
    })

    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const entries = await makeTunnelLister({ credsStore, ledger })()
    expect(entries.find(e => e.slug === "cloudflare-named")!.status).toBe("ready")
    // Ledger record written too.
    expect(await ledger.exists("cloudflare-named")).toBe(true)
  })

  it("rejects setup when hostname is missing", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "cloudflare-named",
      hostname: "",
      tunnelId: "some-id",
    })
    expect(res.isError).toBe(true)
    const credFile = join(home, `${TUNNEL_FAMILY}-creds`, "cloudflare-named.json")
    expect(existsSync(credFile)).toBe(false)
  })

  it("rejects an unknown slug (only setup-requiring slugs are valid)", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "cloudflare-quick",
      hostname: "x",
      tunnelId: "y",
    })
    expect(res.isError).toBe(true)
  })

  it("catalog exposes exactly the built-in providers", () => {
    expect(TUNNEL_CATALOG.map(c => c.slug)).toEqual([
      "cloudflare-quick",
      "cloudflare-named",
      "cloudflare-managed",
      "cloudflare-provisioned",
      "ngrok",
      "cloudflare-token",
    ])
  })
})

// ── ngrok provider: handle + check() logic ──────────────────────────────

describe("ngrok provider", () => {
  it("satisfies the adapter-kit handle shape (slug/requiresSetup/check/capabilities)", () => {
    const ngrok = ngrokTunnelProvider()
    expect(ngrok.slug).toBe("ngrok")
    expect(ngrok.requiresSetup).toBe(true)
    expect(typeof ngrok.check).toBe("function")
    // RemoteProvider lifecycle still intact.
    expect(ngrok.id).toBe("ngrok")
    expect(typeof ngrok.start).toBe("function")
    expect(typeof ngrok.stop).toBe("function")

    // Capabilities: no domain configured → stableUrl false.
    expect(ngrok.capabilities.stableUrl).toBe(false)
    expect(ngrok.capabilities.autostart).toBe(true)
    expect(ngrok.capabilities.customDomain).toBe(true)
    expect(ngrok.capabilities.requiresAuth).toBe(true)
    expect(ngrok.capabilities.hasApi).toBe(true)
  })

  it("stableUrl is true when a domain is provided", () => {
    const ngrok = ngrokTunnelProvider({
      authToken: "tok_deadbeef",
      domain: "myapp.ngrok.io",
    })
    expect(ngrok.capabilities.stableUrl).toBe(true)
  })

  it("stableUrl is false when domain is empty string", () => {
    const ngrok = ngrokTunnelProvider({
      authToken: "tok_deadbeef",
      domain: "",
    })
    expect(ngrok.capabilities.stableUrl).toBe(false)
  })

  it("check() returns true when binary is present AND authtoken is configured", async () => {
    const ngrok = ngrokTunnelProvider({
      authToken: "tok_123",
      probeBinary: async () => true,
    })
    expect(await ngrok.check()).toBe(true)
  })

  it("check() returns false when binary is missing (even with authtoken)", async () => {
    const ngrok = ngrokTunnelProvider({
      authToken: "tok_123",
      probeBinary: async () => false,
    })
    expect(await ngrok.check()).toBe(false)
  })

  it("check() returns false when creds are absent (descriptor-only handle)", async () => {
    // probeBinary injected so the test is deterministic — binary is "present"
    // but creds are absent, so check() returns false.
    const ngrok = ngrokTunnelProvider({
      probeBinary: async () => true,
    })
    expect(await ngrok.check()).toBe(false)
  })
})

// ── ngrok setup_tunnel_provider (multi-field) ───────────────────────────

describe("setup_tunnel_provider — ngrok", () => {
  async function setupTool() {
    const { server, tools } = fakeServer()
    await registerTunnelAdapterTools(server, { home })
    return tools.find(t => t.name === "setup_tunnel_provider")!
  }

  it("schema exposes slug + named fields + ngrok fields (authToken, domain)", async () => {
    const tool = await setupTool()
    const shapeKeys = Object.keys(tool.shape).sort()
    expect(shapeKeys).toEqual(
      [
        "slug",
        "authToken",
        "connectorTokenFile",
        "credentialsFile",
        "domain",
        "hostname",
        "tunnelId",
        "zones",
        "zoneTokens",
        "provisionerUrl",
        "apiKey",
        "oidcIssuer",
        "oidcClientId",
        "oidcScopes",
      ].sort(),
    )
    expect(tool.shape).not.toHaveProperty("value")
  })

  it("marks ngrok fields as sensitive", async () => {
    const tool = await setupTool()
    const authTokenField = tool.shape["authToken"] as { description?: string }
    expect(authTokenField.description?.toLowerCase()).toContain("sensitive")

    const domainField = tool.shape["domain"] as { description?: string }
    expect(domainField.description?.toLowerCase()).toContain("sensitive")
  })

  const NGOK_CREDS: TunnelNgrokCreds = {
    authToken: "tok_cafebabe123",
    domain: "mybot.ngrok.io",
  }

  it("stores ngrok creds and NEVER echoes values", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "ngrok",
      authToken: NGOK_CREDS.authToken,
      domain: NGOK_CREDS.domain!,
    })

    // Response shape: { ok, slug, hint } — no field values.
    expect(res.isError).toBeFalsy()
    const text = res.content[0]!.text

    // Never echo any secret value in the response.
    expect(text).not.toContain(NGOK_CREDS.authToken)
    expect(text).not.toContain(NGOK_CREDS.domain)

    const parsed = JSON.parse(text)
    expect(parsed.ok).toBe(true)
    expect(parsed.slug).toBe("ngrok")
    expect(parsed).not.toHaveProperty("authToken")
    expect(parsed).not.toHaveProperty("domain")

    // Creds actually persisted via the kit store.
    const credFile = join(home, `${TUNNEL_FAMILY}-creds`, "ngrok.json")
    expect(existsSync(credFile)).toBe(true)
    const store = makeTunnelCredsStore(home)
    const stored = (await store.read("ngrok")) as TunnelNgrokCreds | null
    expect(stored?.authToken).toBe(NGOK_CREDS.authToken)
    expect(stored?.domain).toBe(NGOK_CREDS.domain)
  })

  it("stores ngrok creds without optional domain", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "ngrok",
      authToken: "tok_minimal",
    })

    expect(res.isError).toBeFalsy()
    const parsed = JSON.parse(res.content[0]!.text)
    expect(parsed.ok).toBe(true)

    const store = makeTunnelCredsStore(home)
    const stored = (await store.read("ngrok")) as TunnelNgrokCreds | null
    expect(stored?.authToken).toBe("tok_minimal")
    expect(stored?.domain).toBeUndefined()
  })

  it("flips ngrok to ready after a successful setup", async () => {
    const tool = await setupTool()
    await tool.handler({
      slug: "ngrok",
      authToken: NGOK_CREDS.authToken,
    })

    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const entries = await makeTunnelLister({ credsStore, ledger })()
    expect(entries.find(e => e.slug === "ngrok")!.status).toBe("ready")
    // Ledger record written too.
    expect(await ledger.exists("ngrok")).toBe(true)
  })

  it("rejects ngrok setup when authToken is missing", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "ngrok",
      authToken: "",
    })
    expect(res.isError).toBe(true)
    const text = res.content[0]!.text
    expect(JSON.parse(text).hint).toContain("authToken")
    // No file written on failure.
    const credFile = join(home, `${TUNNEL_FAMILY}-creds`, "ngrok.json")
    expect(existsSync(credFile)).toBe(false)
  })

  it("promotes named promos work independently of ngrok (cross-slug isolation)", async () => {
    // Setup both and verify each is ready independently.
    const tool = await setupTool()
    await tool.handler({
      slug: "cloudflare-named",
      hostname: "agent.example.com",
      tunnelId: "11111111-2222-3333-4444-555555555555",
    })
    await tool.handler({
      slug: "ngrok",
      authToken: "tok_independent",
    })

    const credsStore = makeTunnelCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const entries = await makeTunnelLister({ credsStore, ledger })()

    expect(entries.find(e => e.slug === "cloudflare-named")!.status).toBe("ready")
    expect(entries.find(e => e.slug === "ngrok")!.status).toBe("ready")
    expect(await credsStore.exists("cloudflare-named")).toBe(true)
    expect(await credsStore.exists("ngrok")).toBe(true)
  })

  it("rejects an unknown slug (not quick, not named, not ngrok)", async () => {
    const tool = await setupTool()
    const res = await tool.handler({
      slug: "unknown-provider",
      authToken: "x",
    })
    expect(res.isError).toBe(true)
  })
})

// ── setup_tunnel_provider — cloudflare-managed ──────────────────────────────────

describe("setup_tunnel_provider — cloudflare-managed", () => {
  const ZONES = JSON.stringify([
    { zone: "example.com", accountId: "acct", tokenRef: "stored:examplecom" },
    { zone: "example.dev", accountId: "acct", tokenRef: "env:CF_TOKEN_EXAMPLE_DEV", maxLabels: 2 },
  ])
  const TOKEN = "cf-api-token-should-never-be-echoed"

  async function setupTool(): Promise<Registered> {
    const { server, tools } = fakeServer()
    await registerTunnelAdapterTools(server, { home })
    return tools.find(t => t.name === "setup_tunnel_provider")!
  }

  it("stores zones + token map 0600 and never echoes the token", async () => {
    const tool = await setupTool()
    expect((tool.shape["zoneTokens"] as { description?: string }).description?.toLowerCase()).toContain(
      "sensitive",
    )
    const res = await tool.handler({
      slug: "cloudflare-managed",
      zones: ZONES,
      zoneTokens: JSON.stringify({ examplecom: TOKEN }),
    })
    expect(res.isError).toBeFalsy()
    expect(res.content[0]!.text).not.toContain(TOKEN)
    const store = makeTunnelCredsStore(home)
    expect(await store.read("cloudflare-managed")).toEqual({
      zones: ZONES,
      zoneTokens: JSON.stringify({ examplecom: TOKEN }),
    })
    const { statSync } = await import("node:fs")
    const mode = statSync(join(home, `${TUNNEL_FAMILY}-creds`, "cloudflare-managed.json")).mode
    if (process.platform !== "win32") expect(mode & 0o077).toBe(0)
  })

  it("rejects an invalid zone list or a dangling stored: ref without storing anything", async () => {
    const tool = await setupTool()
    const bad = await tool.handler({
      slug: "cloudflare-managed",
      zones: JSON.stringify([{ zone: "example.com", accountId: "acct", tokenRef: TOKEN }]),
    })
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toMatch(/reference/)
    expect(bad.content[0]!.text).not.toContain(TOKEN)

    const dangling = await tool.handler({ slug: "cloudflare-managed", zones: ZONES })
    expect(dangling.isError).toBe(true)
    expect(dangling.content[0]!.text).toMatch(/stored:examplecom/)
    expect(existsSync(join(home, `${TUNNEL_FAMILY}-creds`, "cloudflare-managed.json"))).toBe(false)
  })
})

// ── tunnel_login ────────────────────────────────────────────────────────────────

describe("tunnel_login tool", () => {
  async function tools() {
    const { server, tools } = fakeServer()
    await registerTunnelAdapterTools(server, { home })
    return {
      login: tools.find(t => t.name === "tunnel_login")!,
      setup: tools.find(t => t.name === "setup_tunnel_provider")!,
    }
  }

  it("rejects providers without a login", async () => {
    const { login } = await tools()
    const res = await login.handler({ slug: "cloudflare-named" })
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toMatch(/has no login/)
  })

  it("reports a clear error when cloudflare-provisioned is not configured", async () => {
    const { login } = await tools()
    const res = await login.handler({ slug: "cloudflare-provisioned" })
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toMatch(/not configured/)
  })

  it("stores the provisioned config via setup_tunnel_provider (https enforced)", async () => {
    const { setup } = await tools()
    const bad = await setup.handler({
      slug: "cloudflare-provisioned",
      provisionerUrl: "http://api.example.com",
      oidcIssuer: "https://auth.example.com",
      oidcClientId: "395156406061302022",
    })
    expect(bad.isError).toBe(true)
    const ok = await setup.handler({
      slug: "cloudflare-provisioned",
      provisionerUrl: "https://api.example.com/tunnels",
      oidcIssuer: "https://auth.example.com",
      oidcClientId: "395156406061302022",
    })
    expect(ok.isError).toBeFalsy()
    expect(await makeTunnelCredsStore(home).read("cloudflare-provisioned")).toEqual({
      provisionerUrl: "https://api.example.com/tunnels",
      oidcIssuer: "https://auth.example.com",
      oidcClientId: "395156406061302022",
    })
  })
})

// ── tunnelLogin (shared by MCP / HTTP / CLI) ────────────────────────────────────

describe("tunnelLogin", () => {
  // The provisioned provider keeps its OIDC session under $AGENTPROTO_HOME:
  // never let a test read or clear the developer's real ~/.agentproto.
  let prevHome: string | undefined
  beforeEach(() => {
    prevHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
  })

  it("errors for providers without a login, and when unconfigured", async () => {
    const { tunnelLogin } = await import("../tunnels/adapters.js")
    expect(await tunnelLogin("cloudflare-named", { home })).toEqual({ error: "provider 'cloudflare-named' has no login" })
    expect(await tunnelLogin("cloudflare-provisioned", { home })).toMatchObject({ error: /not configured/ })
  })

  it("begin → same pending prompt on repeat → logout", async () => {
    const { createServer } = await import("node:http")
    let deviceCalls = 0
    const idp = createServer((req, res) => {
      const base = `http://127.0.0.1:${(idp.address() as { port: number }).port}`
      res.setHeader("content-type", "application/json")
      if (req.url === "/.well-known/openid-configuration") {
        res.end(JSON.stringify({
          token_endpoint: `${base}/token`,
          device_authorization_endpoint: `${base}/device_authorization`,
        }))
      } else if (req.url === "/device_authorization") {
        deviceCalls++
        res.end(JSON.stringify({
          device_code: "dc",
          user_code: "WXYZ-1234",
          verification_uri: `${base}/device`,
          expires_in: 600,
          interval: 3600,
        }))
      } else {
        res.statusCode = 400
        res.end(JSON.stringify({ error: "authorization_pending" }))
      }
    })
    await new Promise<void>(r => idp.listen(0, "127.0.0.1", () => r()))
    try {
      const base = `http://127.0.0.1:${(idp.address() as { port: number }).port}`
      const { tunnelLogin } = await import("../tunnels/adapters.js")
      await makeTunnelCredsStore(home).write("cloudflare-provisioned", {
        provisionerUrl: "http://127.0.0.1:1",
        oidcIssuer: base,
        oidcClientId: "client-1",
      })
      const first = await tunnelLogin("cloudflare-provisioned", { home })
      expect(first).toMatchObject({ status: "pending", userCode: "WXYZ-1234" })
      const again = await tunnelLogin("cloudflare-provisioned", { home })
      expect(again).toMatchObject({ status: "pending", userCode: "WXYZ-1234" })
      expect(deviceCalls).toBe(1)
      expect(JSON.stringify(again)).not.toMatch(/dc|token/i)
      expect(await tunnelLogin("cloudflare-provisioned", { home, logout: true })).toEqual({ status: "logged_out" })
    } finally {
      idp.close()
    }
  })
})

describe("setupTunnelProvider / tunnelLoginState (HTTP-facing helpers)", () => {
  // The provisioned provider keeps its OIDC session under $AGENTPROTO_HOME:
  // never let a test read or clear the developer's real ~/.agentproto.
  let prevHome: string | undefined
  beforeEach(() => {
    prevHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
  })

  it("setup validates, stores 0600 and never echoes; state never starts a login", async () => {
    const { setupTunnelProvider, tunnelLoginState } = await import("../tunnels/adapters.js")
    const bad = await setupTunnelProvider(
      "cloudflare-provisioned",
      { provisionerUrl: "http://api.example.com", oidcIssuer: "https://auth.example.com", oidcClientId: "c" },
      { home },
    )
    expect(bad.ok).toBe(false)
    expect(await setupTunnelProvider("cloudflare-quick", {}, { home })).toEqual({
      ok: false,
      hint: "provider 'cloudflare-quick' is not configurable",
    })
    const ok = await setupTunnelProvider(
      "cloudflare-provisioned",
      { provisionerUrl: "https://api.example.com", oidcIssuer: "https://auth.example.com", oidcClientId: "client-xyz", junk: "x" },
      { home },
    )
    expect(ok.ok).toBe(true)
    expect(JSON.stringify(ok)).not.toContain("client-xyz")
    expect(await makeTunnelCredsStore(home).read("cloudflare-provisioned")).toEqual({
      provisionerUrl: "https://api.example.com",
      oidcIssuer: "https://auth.example.com",
      oidcClientId: "client-xyz",
    })
    // No network: reading the state of a never-logged-in provider is pure.
    expect(await tunnelLoginState("cloudflare-provisioned", { home })).toEqual({ status: "logged_out" })
    expect(await tunnelLoginState("ngrok", { home })).toEqual({ error: "provider 'ngrok' has no login" })
  })
})
