import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { makeSetupLedger, type AdapterEntry } from "@agentproto/provider-kit"
import {
  SANDBOX_CATALOG,
  SANDBOX_FAMILY,
  makeSandboxCredsStore,
  makeSandboxLister,
  makeSandboxResolver,
  registerSandboxAdapterTools,
  toSandboxInfo,
  type SandboxAdapterInfo,
} from "../adapters.js"
import { describeSandboxLifecycle, resolveSandboxProvider } from "../providers/registry.js"
import { localSandboxProvider } from "../providers/local.js"

// ── fake McpServer that captures registered tools ──────────────────────────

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

/** Fake e2b module shape — same export the real `@agentproto/sandbox-e2b` uses. */
function fakeE2bModule(): Record<string, unknown> {
  return {
    e2bSandboxProvider: {
      boot: async () => ({
        mcpUrl: "https://fake/mcp",
        sandboxId: "sbx_fake",
        stop: async () => {},
      }),
      usage: async () => [],
    },
  }
}

const E2B_CREDS = { apiKey: "e2b_test_key" }

// ── fixtures ─────────────────────────────────────────────────────────────

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sandbox-adapters-"))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

// ── catalog ──────────────────────────────────────────────────────────────

describe("sandbox catalog", () => {
  it("exposes local, e2b, computer, box, instabox, gaara, modal, daytona in order", () => {
    expect(SANDBOX_CATALOG.map((c) => c.slug)).toEqual([
      "local",
      "e2b",
      "computer",
      "box",
      "instabox",
      "gaara",
      "modal",
      "daytona",
    ])
  })
})

// ── resolver ─────────────────────────────────────────────────────────────

describe("resolveSandboxProvider", () => {
  it("resolves the built-in local provider without any import", async () => {
    const handle = await resolveSandboxProvider("local")
    expect(handle?.slug).toBe("local")
    expect(handle?.requiresSetup).toBe(false)
    expect(handle?.provider).toBe(localSandboxProvider)
  })

  it("returns null for e2b when the package isn't importable", async () => {
    const handle = await resolveSandboxProvider("e2b", {
      importPackage: async () => {
        throw new Error("Cannot find module '@agentproto/sandbox-e2b'")
      },
    })
    expect(handle).toBeNull()
  })

  it("resolves e2b when the package is importable, wrapping the bare SandboxProvider", async () => {
    const handle = await resolveSandboxProvider("e2b", {
      creds: E2B_CREDS,
      importPackage: async () => fakeE2bModule(),
    })
    expect(handle?.slug).toBe("e2b")
    expect(handle?.requiresSetup).toBe(true)
    expect(handle?.setupFields?.map((f) => f.name)).toEqual(["apiKey"])
    expect(typeof handle?.provider.boot).toBe("function")
  })

  it("fills the provider's control-plane env var from the stored apiKey cred when unset (so setup actually authenticates boot)", async () => {
    const saved = process.env.E2B_API_KEY
    delete process.env.E2B_API_KEY
    try {
      await resolveSandboxProvider("e2b", {
        creds: E2B_CREDS,
        importPackage: async () => fakeE2bModule(),
      })
      expect(process.env.E2B_API_KEY).toBe(E2B_CREDS.apiKey)
    } finally {
      if (saved === undefined) delete process.env.E2B_API_KEY
      else process.env.E2B_API_KEY = saved
    }
  })

  it("never overwrites an explicit control-plane env var with the stored cred (env wins)", async () => {
    const saved = process.env.E2B_API_KEY
    process.env.E2B_API_KEY = "from_env_wins"
    try {
      await resolveSandboxProvider("e2b", {
        creds: E2B_CREDS,
        importPackage: async () => fakeE2bModule(),
      })
      expect(process.env.E2B_API_KEY).toBe("from_env_wins")
    } finally {
      if (saved === undefined) delete process.env.E2B_API_KEY
      else process.env.E2B_API_KEY = saved
    }
  })

  it("returns null for modal (no package published yet)", async () => {
    expect(await resolveSandboxProvider("modal")).toBeNull()
  })

  it("resolves daytona with its capabilities, setup field and DAYTONA_API_KEY wiring", async () => {
    const saved = process.env.DAYTONA_API_KEY
    delete process.env.DAYTONA_API_KEY
    try {
      const handle = await resolveSandboxProvider("daytona", {
        creds: { apiKey: "dtn_test_key" },
        importPackage: async () => ({
          daytonaSandboxProvider: {
            boot: async () => ({ mcpUrl: "https://fake/mcp", sandboxId: "sbx_d", stop: async () => {} }),
          },
        }),
      })
      expect(handle?.slug).toBe("daytona")
      expect(handle?.requiresSetup).toBe(true)
      expect(handle?.setupFields?.map((f) => f.name)).toEqual(["apiKey"])
      expect(handle?.capabilities).toMatchObject({
        lifecyclePause: true,
        exec: true,
        wake: "api-call",
        timeoutAction: "pause",
      })
      expect(process.env.DAYTONA_API_KEY).toBe("dtn_test_key")
    } finally {
      if (saved === undefined) delete process.env.DAYTONA_API_KEY
      else process.env.DAYTONA_API_KEY = saved
    }
  })

  it("returns null for daytona when its package isn't importable", async () => {
    const handle = await resolveSandboxProvider("daytona", {
      importPackage: async () => {
        throw new Error("Cannot find module '@agentproto/sandbox-daytona'")
      },
    })
    expect(handle).toBeNull()
  })

  it("returns null for an unknown slug", async () => {
    expect(await resolveSandboxProvider("does-not-exist")).toBeNull()
  })

  it("resolves auto's nested providers with their OWN stored creds rows", async () => {
    const credsStore = makeSandboxCredsStore(home)
    await credsStore.write("computer", {
      apiKey: "computer-token",
      controllerUrl: "http://controller:7110",
    })
    await credsStore.write("e2b", E2B_CREDS)

    const savedToken = process.env.COMPUTER_CONTROLLER_TOKEN
    const savedKey = process.env.E2B_API_KEY
    delete process.env.COMPUTER_CONTROLLER_TOKEN
    delete process.env.E2B_API_KEY
    try {
      const capacity = Object.assign(new Error("host full"), { code: "host-capacity" })
      const resolver = makeSandboxResolver(credsStore, {
        importPackage: async packageName =>
          packageName === "@agentproto/sandbox-computer"
            ? { computerSandboxProvider: { boot: async () => Promise.reject(capacity) } }
            : fakeE2bModule(),
      })

      const auto = await resolver("auto")
      expect(auto?.slug).toBe("auto")
      const result = await auto!.provider.boot(
        { provider: "auto", config: { overflow: { enabled: true } } },
        { env: {} },
      )

      expect(result.provider).toBe("e2b")
      expect(process.env.COMPUTER_CONTROLLER_TOKEN).toBe("computer-token")
      expect(process.env.E2B_API_KEY).toBe(E2B_CREDS.apiKey)
    } finally {
      if (savedToken === undefined) delete process.env.COMPUTER_CONTROLLER_TOKEN
      else process.env.COMPUTER_CONTROLLER_TOKEN = savedToken
      if (savedKey === undefined) delete process.env.E2B_API_KEY
      else process.env.E2B_API_KEY = savedKey
    }
  })
})

// ── lister: status classification ───────────────────────────────────────

describe("sandbox lister", () => {
  it("classifies local as ready, e2b/computer/box/instabox/gaara/modal/daytona as supported when none are importable", async () => {
    const credsStore = makeSandboxCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const resolver = makeSandboxResolver(credsStore, {
      importPackage: async () => {
        throw new Error("not installed")
      },
    })
    const lister = makeSandboxLister({ credsStore, ledger, resolver })

    const entries = await lister()
    expect(entries.map((e) => e.slug)).toEqual([
      "local",
      "e2b",
      "computer",
      "box",
      "instabox",
      "gaara",
      "modal",
      "daytona",
    ])

    const local = entries[0]!
    expect(local.status).toBe("ready")
    expect(local.info?.capabilities.networkEgress).toBe(true)

    for (const slug of ["e2b", "computer", "box", "instabox", "gaara", "modal", "daytona"]) {
      const entry = entries.find((e) => e.slug === slug)!
      expect(entry.status).toBe("supported")
      expect(entry.version).toBe("not installed")
      expect(entry.info).toBeUndefined()
    }
  })

  it("classifies e2b as available (no creds) once the package is importable", async () => {
    const credsStore = makeSandboxCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const resolver = makeSandboxResolver(credsStore, {
      importPackage: async () => fakeE2bModule(),
    })
    const lister = makeSandboxLister({ credsStore, ledger, resolver })

    const entries = await lister()
    const e2b = entries.find((e) => e.slug === "e2b")!
    expect(e2b.status).toBe("available")
    expect(e2b.info?.capabilities).toBeTruthy()
  })

  it("classifies e2b as ready once creds are stored", async () => {
    const credsStore = makeSandboxCredsStore(home)
    const ledger = makeSetupLedger({ home })
    await credsStore.write("e2b", E2B_CREDS)

    const resolver = makeSandboxResolver(credsStore, {
      importPackage: async () => fakeE2bModule(),
    })
    const lister = makeSandboxLister({ credsStore, ledger, resolver })

    const entries = await lister()
    const e2b = entries.find((e) => e.slug === "e2b")!
    expect(e2b.status).toBe("ready")
  })

  it("never leaks cred values into the listed entries (toInfo is capabilities-only)", async () => {
    const credsStore = makeSandboxCredsStore(home)
    const ledger = makeSetupLedger({ home })
    await credsStore.write("e2b", E2B_CREDS)

    const resolver = makeSandboxResolver(credsStore, {
      importPackage: async () => fakeE2bModule(),
    })
    const entries = await makeSandboxLister({ credsStore, ledger, resolver })()
    const blob = JSON.stringify(entries)
    expect(blob).not.toContain(E2B_CREDS.apiKey)
  })

  it("describes the declared lifecycle per slug, and nothing for an unknown one", () => {
    expect(describeSandboxLifecycle("e2b")).toBe(
      "wake: http-inbound, timeoutAction: pause, maxSessionMs: 3600000",
    )
    expect(describeSandboxLifecycle("local")).toBe(
      "wake: none, timeoutAction: none declared, maxSessionMs: none declared",
    )
    expect(describeSandboxLifecycle("nope")).toBeNull()
  })

  it("every provider the registry knows declares how it wakes", () => {
    for (const { slug } of SANDBOX_CATALOG) {
      expect(describeSandboxLifecycle(slug), slug).not.toContain("wake: none declared")
    }
  })

  it("toSandboxInfo carries only the capability set", async () => {
    const handle = await resolveSandboxProvider("local")
    const info = toSandboxInfo(handle!)
    expect(Object.keys(info)).toEqual(["capabilities"])
  })
})

// ── list_sandbox_providers tool ─────────────────────────────────────────

describe("list_sandbox_providers tool", () => {
  it("registers a parameterless tool returning the status-classified catalog", async () => {
    const { server, tools } = fakeServer()
    await registerSandboxAdapterTools(server, {
      home,
      resolveSandboxProvider: makeSandboxResolver(makeSandboxCredsStore(home), {
        importPackage: async () => fakeE2bModule(),
      }),
    })

    const listTool = tools.find((t) => t.name === "list_sandbox_providers")!
    expect(listTool).toBeTruthy()
    expect(listTool.shape).toEqual({})

    const res = await listTool.handler({})
    expect(res.isError).toBeFalsy()
    const entries = JSON.parse(
      res.content[0]!.text,
    ) as AdapterEntry<SandboxAdapterInfo>[]
    expect(entries).toHaveLength(8)
    expect(entries.map((e) => e.slug).sort()).toEqual([
      "box",
      "computer",
      "daytona",
      "e2b",
      "gaara",
      "instabox",
      "local",
      "modal",
    ])
  })
})

// ── setup_sandbox_provider tool (multi-field form) ──────────────────────

describe("setup_sandbox_provider tool", () => {
  async function setupTool() {
    const { server, tools } = fakeServer()
    await registerSandboxAdapterTools(server, {
      home,
      resolveSandboxProvider: makeSandboxResolver(makeSandboxCredsStore(home), {
        importPackage: async () => fakeE2bModule(),
      }),
    })
    return tools.find((t) => t.name === "setup_sandbox_provider")!
  }

  it("schema exposes slug + apiKey — no single 'value'", async () => {
    const tool = await setupTool()
    const shapeKeys = Object.keys(tool.shape).sort()
    expect(shapeKeys).toEqual(["apiKey", "slug"])
    expect(tool.shape).not.toHaveProperty("value")
  })

  it("marks apiKey as sensitive in its schema annotation", async () => {
    const tool = await setupTool()
    const apiKeyField = tool.shape["apiKey"] as { description?: string }
    expect(apiKeyField.description?.toLowerCase()).toContain("sensitive")
  })

  it("writes creds via the kit creds store and marks the ledger, without echoing the value", async () => {
    const tool = await setupTool()
    const res = await tool.handler({ slug: "e2b", apiKey: E2B_CREDS.apiKey })

    expect(res.isError).toBeFalsy()
    const text = res.content[0]!.text
    expect(text).not.toContain(E2B_CREDS.apiKey)

    const parsed = JSON.parse(text)
    expect(parsed.ok).toBe(true)
    expect(parsed.slug).toBe("e2b")
    expect(parsed).not.toHaveProperty("apiKey")

    const credFile = join(home, `${SANDBOX_FAMILY}-creds`, "e2b.json")
    expect(existsSync(credFile)).toBe(true)
    const store = makeSandboxCredsStore(home)
    expect(await store.read("e2b")).toEqual(E2B_CREDS)

    const ledger = makeSetupLedger({ home })
    expect(await ledger.exists("e2b")).toBe(true)
  })

  it("flips e2b to ready after a successful setup", async () => {
    const tool = await setupTool()
    await tool.handler({ slug: "e2b", apiKey: E2B_CREDS.apiKey })

    const credsStore = makeSandboxCredsStore(home)
    const ledger = makeSetupLedger({ home })
    const resolver = makeSandboxResolver(credsStore, {
      importPackage: async () => fakeE2bModule(),
    })
    const entries = await makeSandboxLister({ credsStore, ledger, resolver })()
    expect(entries.find((e) => e.slug === "e2b")!.status).toBe("ready")
  })

  it("rejects setup when apiKey is missing", async () => {
    const tool = await setupTool()
    const res = await tool.handler({ slug: "e2b", apiKey: "" })
    expect(res.isError).toBe(true)
    const credFile = join(home, `${SANDBOX_FAMILY}-creds`, "e2b.json")
    expect(existsSync(credFile)).toBe(false)
  })

  it("rejects an unconfigurable slug (local needs no setup)", async () => {
    const tool = await setupTool()
    const res = await tool.handler({ slug: "local", apiKey: "x" })
    expect(res.isError).toBe(true)
  })

  it("rejects an unknown slug", async () => {
    const tool = await setupTool()
    const res = await tool.handler({ slug: "unknown-provider", apiKey: "x" })
    expect(res.isError).toBe(true)
  })
})

describe("stored sandbox provider creds survive a fresh registry", () => {
  const CRED_PROVIDERS = [
    { slug: "e2b", envVar: "E2B_API_KEY", exportName: "e2bSandboxProvider" },
    { slug: "box", envVar: "BOX_API_KEY", exportName: "boxSandboxProvider" },
    { slug: "computer", envVar: "COMPUTER_CONTROLLER_TOKEN", exportName: "computerSandboxProvider" },
    { slug: "instabox", envVar: "INSTABOX_API_KEY", exportName: "instaboxSandboxProvider" },
    { slug: "gaara", envVar: "GAARA_API_KEY", exportName: "gaaraSandboxProvider" },
    { slug: "daytona", envVar: "DAYTONA_API_KEY", exportName: "daytonaSandboxProvider" },
  ] as const

  it("resolves ready handles from stored creds only (no env, no network)", async () => {
    const store = makeSandboxCredsStore(home)
    for (const p of CRED_PROVIDERS) {
      await store.write(p.slug, { apiKey: `stored-${p.slug}-key` })
    }

    const saved: Record<string, string | undefined> = {}
    for (const p of CRED_PROVIDERS) {
      saved[p.envVar] = process.env[p.envVar]
      delete process.env[p.envVar]
    }
    try {
      const resolver = makeSandboxResolver(makeSandboxCredsStore(home), {
        importPackage: async (packageName: string) => {
          const match = CRED_PROVIDERS.find((p) => packageName === `@agentproto/sandbox-${p.slug}`)
          if (!match) return { [packageName]: {} }
          return {
            [match.exportName]: {
              boot: async () => ({ mcpUrl: "https://fake/mcp", sandboxId: "sbx_fake", stop: async () => {} }),
            },
          }
        },
      })
      for (const p of CRED_PROVIDERS) {
        const handle = await resolver(p.slug)
        expect(handle).not.toBeNull()
        expect(handle?.slug).toBe(p.slug)
        expect(await handle!.check()).toBe(true)
        // The stored key is applied for the provider SDK, but never printed.
        expect((process.env[p.envVar] ?? "").length > 0).toBe(true)
        expect(process.env[p.envVar] === `stored-${p.slug}-key`).toBe(true)
      }
    } finally {
      for (const p of CRED_PROVIDERS) {
        if (saved[p.envVar] === undefined) delete process.env[p.envVar]
        else process.env[p.envVar] = saved[p.envVar]!
      }
    }
  })
})
