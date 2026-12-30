/**
 * The catalog-facing `app` verbs (`catalog`, `uninstall`, `update`, `store`,
 * and `list`'s empty hint) against a mocked daemon /mcp client: the right
 * tool + arguments per verb, both output formats, and browser-opening only
 * through `lib/open-browser.js`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Imported AFTER beforeEach points HOME at a temp dir (commands/app.ts
// resolves the app registry from the module-load-time home dir).
type AppModule = typeof import("../commands/app.js")
let appModule: AppModule | null = null
async function load(): Promise<AppModule> {
  if (!appModule) throw new Error("module not loaded yet")
  return appModule
}

const h = vi.hoisted(() => {
  return {
    calls: [] as { name: string; arguments: Record<string, unknown> }[],
    // Tool name -> callTool result (or Error to simulate a daemon failure).
    responses: {} as Record<string, unknown>,
  }
})

vi.mock("../app-serve.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../app-serve.js")>()
  return {
    ...mod,
    resolveDaemonMcpUrl: vi.fn(async () => "http://127.0.0.1:18790/mcp"),
    createDaemonMcpClientGetter: vi.fn(
      (_url: string, _name: string) =>
        async () => ({
          callTool: async (req: { name: string; arguments: Record<string, unknown> }) => {
            h.calls.push({ name: req.name, arguments: req.arguments })
            const r = h.responses[req.name]
            if (r instanceof Error) throw r
            return r
          },
        }),
    ),
  }
})

vi.mock("../lib/open-browser.js", () => ({
  openInBrowser: vi.fn(),
}))

import { openInBrowser } from "../lib/open-browser.js"

let home: string
const originalHome = process.env.HOME

function result(texts: unknown[], isError = false) {
  return {
    isError,
    content: (texts as unknown[]).map((text) => ({ type: "text", text: typeof text === "string" ? text : JSON.stringify(text) })),
  }
}

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline") }))
  home = await mkdtemp(join(tmpdir(), "app-verbs-"))
  process.env.HOME = home
  h.calls.length = 0
  h.responses = {}
  vi.mocked(openInBrowser).mockClear()
  appModule = await import("../commands/app.js")
})

afterEach(async () => {
  vi.unstubAllGlobals()
  process.env.HOME = originalHome
  await rm(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function of(fn: (m: AppModule) => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const so = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => { out.push(String(c)); return true })
  const se = vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => { err.push(String(c)); return true })
  const code = await fn(appModule!)
  so.mockRestore()
  se.mockRestore()
  return { code, out: out.join(""), err: err.join("") }
}

const CATALOG_ENTRIES = [
  {
    appId: "@acme/greeter",
    version: "1.2.0",
    tier: "bundle",
    origin: "default",
    catalogUrl: "https://catalog.example/apps.json",
    installed: false,
    source: { kind: "agentapp", url: "https://releases.example/greeter-1.2.0.agentapp", sha256: "ff" },
  },
  {
    appId: "@acme/installed",
    version: "0.3.0",
    instance: "git",
    tier: "git",
    origin: "default",
    installed: true,
    updateAvailable: true,
    source: { kind: "git", url: "https://github.com/acme/installed", sha: "abc", ref: "main" },
  },
]

describe("looksLikeAppId", () => {
  it("matches @scope/name only", async () => {
    const m = await load()
    expect(m.looksLikeAppId("@acme/greeter")).toBe(true)
    expect(m.looksLikeAppId("greeter")).toBe(false)
    expect(m.looksLikeAppId("site.agentapp")).toBe(false)
    expect(m.looksLikeAppId("https://x/y")).toBe(false)
  })
})

describe("app catalog", () => {
  beforeEach(() => {
    h.responses.app_catalog = result([CATALOG_ENTRIES, { warnings: ["catalog source https://c: boom"] }])
  })

  it("lists entries as plain rows and prints source warnings", async () => {
    const { code, out, err } = await of((m) => m.runAppCatalog([]))
    expect(code).toBe(0)
    expect(h.calls).toEqual([{ name: "app_catalog", arguments: {} }])
    expect(out).toContain("@acme/greeter  v1.2.0  bundle  not installed  default")
    expect(out).toContain("@acme/installed  v0.3.0  git  installed  update available  default")
    expect(out).not.toContain("greeter-1.2.0.agentapp")
    expect(err).toContain("warning: catalog source https://c: boom")
  })

  it("separates installed, available, and builtin entries and labels builtins", async () => {
    h.responses.app_catalog = result([
      [
        CATALOG_ENTRIES[1],
        CATALOG_ENTRIES[0],
        {
          appId: "@agentproto/sessions-panel",
          category: "builtin",
          builtin: true,
          installed: true,
        },
      ],
    ])
    const { code, out } = await of((m) => m.runAppCatalog([]))
    expect(code).toBe(0)
    expect(out).toContain("Installed:")
    expect(out).toContain("Available:")
    expect(out).toContain("Builtin:")
    expect(out.indexOf("Installed:")).toBeLessThan(out.indexOf("Available:"))
    expect(out.indexOf("Available:")).toBeLessThan(out.indexOf("Builtin:"))
    const lines = out.split("\n")
    expect(lines.find((l) => l.startsWith("@acme/installed"))).toBe(
      "@acme/installed  v0.3.0  git  installed  update available  default",
    )
    expect(lines.find((l) => l.startsWith("@acme/greeter"))).toBe(
      "@acme/greeter  v1.2.0  bundle  not installed  default",
    )
    expect(lines.find((l) => l.startsWith("@agentproto/sessions-panel"))).toBe(
      "@agentproto/sessions-panel  builtin",
    )
    expect(lines.find((l) => l.startsWith("@agentproto/sessions-panel"))).not.toContain("installed")
  })

  it("lists a showcase apart from Available, with its addresses, never as installable", async () => {
    h.responses.app_catalog = result([
      [
        CATALOG_ENTRIES[0],
        {
      appId: "@scope/pro",
      installable: false,
      installed: false,
      origin: "config",
      catalogUrl: "https://shop.example.test/catalog.json",
      entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
      publisherCatalogUrl: "https://publisher.example.test/catalog.json",
    },
        {
          appId: "@scope/hostile",
          installable: false,
          installed: false,
          entitlement: { required: true, purchaseUrl: "https://a@evil.example/" },
          publisherCatalogUrl: "javascript:alert(1)",
        },
      ],
    ])
    const { code, out } = await of((m) => m.runAppCatalog([]))
    expect(code).toBe(0)
    const available = out.slice(out.indexOf("Available:"), out.indexOf("Listings only"))
    expect(available).toContain("@acme/greeter")
    expect(available).not.toContain("@scope/pro")
    const listed = out.slice(out.indexOf("Listings only"))
    expect(listed).toContain("@scope/pro  buy it at https://shop.example.test/buy  the publisher's catalog is https://publisher.example.test/catalog.json")
    // An address with credentials or another scheme is never printed.
    expect(listed).not.toContain("evil.example")
    expect(listed).not.toContain("javascript:")
  })

  it("--refresh reaches the daemon as refresh: true", async () => {
    await of((m) => m.runAppCatalog(["--refresh"]))
    expect(h.calls[0]!.arguments).toEqual({ refresh: true })
  })

  it("--json prints the entries and warnings verbatim", async () => {
    const { code, out } = await of((m) => m.runAppCatalog(["--json"]))
    const parsed = JSON.parse(out) as { entries: unknown[]; warnings: string[] }
    expect(code).toBe(0)
    expect(parsed.entries).toEqual(CATALOG_ENTRIES)
    expect(parsed.warnings).toEqual(["catalog source https://c: boom"])
  })

  it("--json carries the { sources } block of the daemon, between the entries and the warnings", async () => {
    const sources = [
      {
        catalogUrl: "https://shop.example.test/catalog.json",
        entitlementCatalogUrl: "https://shop.example.test/catalog.json",
        keys: [{ keyId: "k1", publicKey: "AAAA" }],
        latestCoveredUrl: "https://shop.example.test/latest",
      },
    ]
    h.responses.app_catalog = result([CATALOG_ENTRIES, { sources }, { warnings: ["catalog source https://c: boom"] }])
    const { code, out } = await of((m) => m.runAppCatalog(["--json"]))
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(["entries", "sources", "warnings"])
    expect(parsed.sources).toEqual(sources)
  })

  it("--json has no `sources` member when no source announced anything", async () => {
    const { out } = await of((m) => m.runAppCatalog(["--json"]))
    expect(Object.keys(JSON.parse(out) as Record<string, unknown>)).toEqual(["entries", "warnings"])
  })

  it("surfaces a daemon error with the verb's name", async () => {
    h.responses.app_catalog = new Error("daemon down")
    const { code, err } = await of((m) => m.runAppCatalog([]))
    expect(code).toBe(1)
    expect(err).toContain("agentproto app catalog: could not reach the daemon (daemon down)")
  })
})

describe("app uninstall", () => {
  beforeEach(() => {
    h.responses.app_uninstall = result([{ appId: "@acme/greeter" }])
  })

  it("calls app_uninstall and prints a human line", async () => {
    const { code, out } = await of((m) => m.runAppUninstall(["@acme/greeter"]))
    expect(code).toBe(0)
    expect(h.calls).toEqual([{ name: "app_uninstall", arguments: { appId: "@acme/greeter" } }])
    expect(out).toContain("agentproto: uninstalled @acme/greeter")
  })

  it("--json echoes the daemon result", async () => {
    const { code, out } = await of((m) => m.runAppUninstall(["@acme/greeter", "--json"]))
    expect(code).toBe(0)
    expect(JSON.parse(out)).toEqual({ appId: "@acme/greeter" })
  })

  it("a missing appId is usage error exit 2", async () => {
    const { code } = await of((m) => m.runAppUninstall([]))
    expect(code).toBe(2)
    expect(h.calls).toEqual([])
  })
})

describe("app update", () => {
  const PAID = {
    appId: "@acme/reports",
    from: { version: "2.0.0" },
    to: { version: "3.0.0" },
    covered: false,
    reason: "released after the update window\u001b[2J",
    renewal: { url: "https://apps.acme.example/buy", licenseId: "lic_0001" },
  }

  it("says what the license does not cover, and --all leaves it out without failing", async () => {
    h.responses.app_updates = result([{ updates: [PAID, { appId: "@acme/free", from: { version: "1.0.0" }, to: { version: "1.1.0" } }, { ...PAID, appId: "@acme/kept", covered: true }] }])
    h.responses.app_resync = result([{ changed: true }])
    const listed = await of(m => m.runAppUpdate([]))
    expect(listed.out).toMatch(/@acme\/reports  2\.0\.0 -> 3\.0\.0\n  Not covered by its license: released after.*License to renew: lic_0001\./)
    expect(listed.out.match(/Not covered/g)).toHaveLength(1)
    expect(listed.out).not.toContain("\u001b")

    h.calls.length = 0
    const all = await of(m => m.runAppUpdate(["--all"]))
    expect(all.code).toBe(0)
    expect(all.err).toMatch(/@acme\/reports was left as it is\. Not covered/)
    expect(h.calls.filter(c => c.name === "app_resync").map(c => c.arguments.appId)).toEqual(["@acme/free", "@acme/kept"])
  })

  it("--all installs the covered version when there is one, and the list names it", async () => {
    h.responses.app_updates = result([{ updates: [PAID, { ...PAID, appId: "@acme/older", from: { version: "1.0.0" }, coveredVersion: "2.5.0" }] }])
    h.responses.app_resync = result([{ changed: true, version: "2.5.0", insteadOf: { version: "3.0.0" } }])
    const listed = await of(m => m.runAppUpdate([]))
    expect(listed.out).toContain("Its license covers 2.5.0, which can be installed.")
    expect(listed.out.match(/can be installed/g)).toHaveLength(1)

    h.calls.length = 0
    const all = await of(m => m.runAppUpdate(["--all"]))
    expect(all.code).toBe(0)
    expect(h.calls.filter(c => c.name === "app_resync").map(c => c.arguments.appId)).toEqual(["@acme/older"])
    expect(all.err).toContain("@acme/reports was left as it is")
    expect(all.err).not.toContain("@acme/older")
    expect(all.out).toContain('"insteadOf":{"version":"3.0.0"}')
  })

  const UPDATES = result([
    {
      updates: [
        {
          appId: "@acme/installed",
          from: { version: "0.3.0", sha256: "old" },
          to: { version: "0.4.0", sha256: "new", url: "https://c/bundle.agentapp" },
          catalogUrl: "https://c",
        },
      ],
      upToDate: [],
      notListed: [],
      untracked: [],
    },
  ])
  const NO_UPDATES = result([{ updates: [], upToDate: [], notListed: [], untracked: [] }])

  it("with no appId: app_updates lists the updates and the apply hint", async () => {
    h.responses.app_updates = UPDATES
    const { code, out } = await of((m) => m.runAppUpdate([]))
    expect(code).toBe(0)
    expect(h.calls).toEqual([{ name: "app_updates", arguments: {} }])
    expect(out).toContain("@acme/installed  0.3.0 -> 0.4.0")
    expect(out).toContain("agentproto app update <appId>")
    expect(out).toContain("@acme/installed  0.3.0 -> 0.4.0")
  })

  it("with no appId and no updates: a quiet all-clear", async () => {
    h.responses.app_updates = NO_UPDATES
    const { code, out } = await of((m) => m.runAppUpdate([]))
    expect(code).toBe(0)
    expect(out).toContain("everything is up to date")
  })

  it("with an appId: app_resync {appId}", async () => {
    h.responses.app_resync = result([{ changed: true, from: "0.3.0", to: "0.4.0" }])
    const { code, out } = await of((m) => m.runAppUpdate(["@acme/installed"]))
    expect(code).toBe(0)
    expect(h.calls).toEqual([{ name: "app_resync", arguments: { appId: "@acme/installed" } }])
    expect(out).toContain('"changed":true')
  })

  it("--dry-run with an appId: only app_updates, never app_resync", async () => {
    h.responses.app_updates = UPDATES
    const { code, out } = await of((m) => m.runAppUpdate(["@acme/installed", "--dry-run"]))
    expect(code).toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_updates"])
    expect(out).toContain("0.3.0 -> 0.4.0  (dry run)")
  })

  it("--all: each update from app_updates is resynced", async () => {
    h.responses.app_updates = UPDATES
    h.responses.app_resync = result([{ changed: true }])
    const { code } = await of((m) => m.runAppUpdate(["--all"]))
    expect(code).toBe(0)
    expect(h.calls).toEqual([
      { name: "app_updates", arguments: {} },
      { name: "app_resync", arguments: { appId: "@acme/installed" } },
    ])
  })

  it("--all: a failing app_updates fails the command, nothing is resynced", async () => {
    h.responses.app_updates = new Error("connect ECONNREFUSED")
    const { code } = await of((m) => m.runAppUpdate(["--all"]))
    expect(code).not.toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_updates"])
  })

  it("--all --dry-run: lists without resyncing", async () => {
    h.responses.app_updates = UPDATES
    const { code } = await of((m) => m.runAppUpdate(["--all", "--dry-run"]))
    expect(code).toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_updates"])
  })

  it("--json echoes the raw daemon payload", async () => {
    h.responses.app_updates = UPDATES
    const { code, out } = await of((m) => m.runAppUpdate(["--json"]))
    expect(code).toBe(0)
    expect(JSON.parse(out).updates[0]).toEqual({
      appId: "@acme/installed",
      from: { version: "0.3.0", sha256: "old" },
      to: { version: "0.4.0", sha256: "new", url: "https://c/bundle.agentapp" },
      catalogUrl: "https://c",
    })
  })
})

describe("app store", () => {
  it("--print prints just the daemon store URL", async () => {
    const { code, out } = await of((m) => m.runAppStore(["--print"]))
    expect(code).toBe(0)
    expect(out.trim()).toBe("http://127.0.0.1:18790/store")
    expect(vi.mocked(openInBrowser)).not.toHaveBeenCalled()
  })

  it("without --print opens the browser and prints the URL", async () => {
    const { code, out } = await of((m) => m.runAppStore([]))
    expect(code).toBe(0)
    expect(vi.mocked(openInBrowser)).toHaveBeenCalledWith("http://127.0.0.1:18790/store")
    expect(out).toContain("opening http://127.0.0.1:18790/store")
  })
})

describe("app list empty hint", () => {
  it("points at both browse verbs", async () => {
    const { code, out } = await of((m) => m.runAppList())
    expect(code).toBe(0)
    expect(out).toContain("No apps installed. Browse: agentproto app store  (or: agentproto app catalog)")
  })
})

describe("app list — version, source and updates", () => {
  it("prints version, source plus catalogUrl, and update availability from app_updates", async () => {
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(
      join(home, ".agentproto", "apps.json"),
      JSON.stringify({
        apps: [
          {
            appId: "@acme/installed",
            dir: "/apps/installed",
            dataDir: "/data/installed",
            version: "0.3.0",
            source: {
              kind: "agentapp",
              url: "https://releases.example/installed-0.3.0.agentapp",
              catalogId: { url: "https://catalog.example/apps.json", appId: "@acme/installed" },
            },
          },
          {
            appId: "@acme/local",
            dir: "/apps/local",
            dataDir: "/data/local",
          },
        ],
      }),
    )
    h.responses.app_updates = result([
      {
        updates: [
          {
            appId: "@acme/installed",
            from: { version: "0.3.0", sha256: "old-sha" },
            to: { version: "0.4.0", sha256: "new-sha", url: "https://releases.example/installed-0.4.0.agentapp" },
            catalogUrl: "https://catalog.example/apps.json",
          },
        ],
        upToDate: [],
        notListed: [],
        untracked: [],
      },
    ])
    // Reload so app-serve.ts points at THIS test's HOME.
    vi.resetModules()
    appModule = await import("../commands/app.js")
    const { code, out } = await of((m) => m.runAppList())
    expect(code).toBe(0)
    expect(h.calls.some((c) => c.name === "app_updates")).toBe(true)
    const installedLine = out.split("\n").find((l) => l.startsWith("@acme/installed"))
    expect(installedLine).toContain("v0.3.0")
    expect(installedLine).toContain("bundle")
    expect(installedLine).toContain("https://catalog.example/apps.json")
    expect(installedLine).toContain("update available")
    expect(installedLine).toContain("0.3.0 -> 0.4.0")
    const localLine = out.split("\n").find((l) => l.startsWith("@acme/local"))
    expect(localLine).toContain("local")
    expect(localLine).not.toContain("update available")
    expect(out).toContain("dir: /apps/installed")
    expect(out).toContain("data dir: /data/installed")
  })

  it("falls back to a short sha without a version and surfaces replacement updates", async () => {
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(
      join(home, ".agentproto", "apps.json"),
      JSON.stringify({
        apps: [
          {
            appId: "@acme/no-version",
            dir: "/apps/no-version",
            dataDir: "/data/no-version",
            source: { kind: "git", url: "https://github.com/acme/no-version", catalogId: { url: "https://catalog.example/apps.json" } },
          },
          {
            appId: "@acme/old-name",
            dir: "/apps/old-name",
            dataDir: "/data/old-name",
            source: { kind: "agentapp", sha256: "old-sha", catalogId: { url: "https://catalog.example/apps.json" } },
          },
        ],
      }),
    )
    h.responses.app_updates = result([
      {
        updates: [
          {
            appId: "@acme/no-version",
            from: { sha: "abcdef1234567890" },
            to: { sha: "1234567890abcdef", url: "https://example/repo" },
            catalogUrl: "https://catalog.example/apps.json",
          },
          {
            appId: "@acme/old-name",
            replacedBy: "@acme/new-name",
            from: { sha256: "old-sha" },
            to: {},
            catalogUrl: "https://catalog.example/apps.json",
          },
        ],
        upToDate: [],
        notListed: [],
        untracked: [],
      },
    ])
    vi.resetModules()
    appModule = await import("../commands/app.js")
    const { code, out } = await of((m) => m.runAppList())
    expect(code).toBe(0)
    const noVersion = out.split("\n").find((l) => l.startsWith("@acme/no-version"))
    // No recorded or catalogued version: omit `v...` and show short shas.
    expect(noVersion).not.toContain("vabcdef1")
    expect(noVersion).toContain("update available (abcdef1 -> 1234567)")
    const oldName = out.split("\n").find((l) => l.startsWith("@acme/old-name"))
    expect(oldName).toContain("update available (replaced by @acme/new-name)")
    expect(out).not.toContain("[object Object]")
  })

  it("still lists apps when the daemon is unreachable", async () => {
    await mkdir(join(home, ".agentproto"), { recursive: true })
    await writeFile(
      join(home, ".agentproto", "apps.json"),
      JSON.stringify({
        apps: [
          {
            appId: "@acme/git-app",
            dir: "/apps/git-app",
            dataDir: "/data/git-app",
            version: "1.0.0",
            source: { kind: "git", url: "https://github.com/acme/git-app", catalogId: { url: "https://catalog.example/apps.json" } },
          },
        ],
      }),
    )
    h.responses.app_updates = new Error("daemon down")
    vi.resetModules()
    appModule = await import("../commands/app.js")
    const { code, out } = await of((m) => m.runAppList())
    expect(code).toBe(0)
    const line = out.split("\n").find((l) => l.startsWith("@acme/git-app"))
    expect(line).toContain("v1.0.0")
    expect(line).toContain("git")
    expect(line).toContain("https://catalog.example/apps.json")
  })
})
