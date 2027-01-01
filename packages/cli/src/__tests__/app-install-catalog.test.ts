/**
 * `agentproto app install @scope/name` — catalog resolution. A mocked
 * daemon returns `app_catalog`; the CLI must hand `app_install` the entry's
 * pinned source (`{url, sha256}` bundle / `{url, ref?, subdir?, sha}` git,
 * `allowBuild` only with `--allow-build`, plus `catalogUrl`), never call
 * the catalog for an existing path, and fail with a catalog hint on an
 * unknown id. HOME is a temp dir: the registering install writes
 * ~/.agentproto/apps.json.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const h = vi.hoisted(() => {
  return {
    calls: [] as { name: string; arguments: Record<string, unknown> }[],
    responses: {} as Record<string, unknown>,
    connectError: undefined as Error | undefined,
  }
})

vi.mock("../app-serve.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../app-serve.js")>()
  return {
    ...mod,
    resolveDaemonMcpUrl: vi.fn(async () => "http://127.0.0.1:18790/mcp"),
    createDaemonMcpClientGetter: vi.fn(
      (_url: string, _name: string) =>
        async () => {
          if (h.connectError) throw h.connectError
          return {
          callTool: async (req: { name: string; arguments: Record<string, unknown> }) => {
            h.calls.push({ name: req.name, arguments: req.arguments })
            const r = h.responses[req.name]
            if (r instanceof Error) throw r
            return r
          },
          }
        },
    ),
  }
})

type AppModule = typeof import("../commands/app.js")
let appModule: AppModule | null = null

let home: string
let cwd: string
const originalHome = process.env.HOME
const originalCwd = process.cwd()

function result(texts: unknown[], isError = false) {
  return {
    isError,
    content: (texts as unknown[]).map((text) => ({
      type: "text",
      text: typeof text === "string" ? text : JSON.stringify(text),
    })),
  }
}

const APP_MD = `---
schema: app/v1
id: "@scope/name"
name: Name
agents:
  - id: worker
    path: .agentproto/agents/worker/AGENT.md
workflows: []
---

# app
`

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline") }))
  home = await mkdtemp(join(tmpdir(), "app-install-catalog-home-"))
  process.env.HOME = home
  cwd = await mkdtemp(join(tmpdir(), "app-install-catalog-cwd-"))
  process.chdir(cwd)
  h.calls.length = 0
  h.responses = {}
  h.connectError = undefined
  appModule = await import("../commands/app.js")
})

afterEach(async () => {
  vi.unstubAllGlobals()
  process.env.HOME = originalHome
  process.chdir(originalCwd)
  await rm(home, { recursive: true, force: true })
  await rm(cwd, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function of(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const so = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => { out.push(String(c)); return true })
  const se = vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => { err.push(String(c)); return true })
  const code = await fn()
  so.mockRestore()
  se.mockRestore()
  return { code, out: out.join(""), err: err.join("") }
}

function catalogResponse(entry: Record<string, unknown> | null) {
  const entryBlocks: unknown[] = [entry ? [entry] : []]
  h.responses.app_catalog = result(entryBlocks)
  h.responses.app_install = result([{ appId: "@scope/name", version: "1.2.0", dir: "/state/apps/name", dataDir: "/data/name" }])
  // A daemon older than the plan tools: the SDK answers that it does not know the tool.
  h.responses.app_install_plan = new Error("MCP error -32602: Tool app_install_plan not found")
}

/** Stderr of a successful catalog install, minus the daemon target lines. */
const withoutTargetLines = (err: string): string => err.replace(/^agentproto app install: targeting daemon .*\n/gm, "")

/** The trust notice and source, shown once. It goes to stderr so stdout stays machine-readable. */
const bundleNotice = (file: string): string =>
  "This app runs programs on this computer with your permissions. Install it only if you trust where it comes from.\n" +
  "Publisher: unknown (declared, not verified). Source: https://releases.example/" + file + " (package).\n"

describe("app install @scope/name catalog resolution", () => {
  it("a bundle entry installs {url, sha256, catalogUrl}", async () => {
    catalogResponse({
      appId: "@scope/name",
      version: "1.2.0",
      tier: "bundle",
      origin: "default",
      catalogUrl: "https://catalog.example/apps.json",
      installed: false,
      source: { kind: "agentapp", url: "https://releases.example/name-1.2.0.agentapp", sha256: "ff" },
    })
    const { code, out, err } = await of(async () => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(0)
    expect(withoutTargetLines(err)).toBe(bundleNotice("name-1.2.0.agentapp"))
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan", "app_install"])
    expect(h.calls[2]!.arguments).toEqual({
      url: "https://releases.example/name-1.2.0.agentapp",
      sha256: "ff",
      catalogUrl: "https://catalog.example/apps.json",
    })
    expect(out).toContain("installed @scope/name 1.2.0")
    expect(out).toContain("data dir: /data/name")
    expect(out).toContain("open: http://127.0.0.1:18790/apps/%40scope%2Fname/ui/")
    expect(out).not.toContain('"appId"')
  })

  it("--json prints the full install manifest instead of the human summary", async () => {
    catalogResponse({
      appId: "@scope/name",
      version: "1.2.0",
      tier: "bundle",
      origin: "default",
      installed: false,
      source: { kind: "agentapp", url: "https://releases.example/name-1.2.0.agentapp", sha256: "ff" },
    })
    const { code, out, err } = await of(async () => appModule!.runAppInstall(["@scope/name", "--json"]))
    expect(code).toBe(0)
    expect(withoutTargetLines(err)).toBe(bundleNotice("name-1.2.0.agentapp"))
    expect(out).toBe(JSON.stringify({ appId: "@scope/name", version: "1.2.0", dir: "/state/apps/name", dataDir: "/data/name" }) + "\n")
  })

  it("the summary lists warnings, unmet requirements and services that did not start, and points to --json", async () => {
    catalogResponse({
      appId: "@scope/name",
      version: "1.2.0",
      tier: "bundle",
      origin: "default",
      installed: false,
      source: { kind: "agentapp", url: "https://releases.example/name-1.2.0.agentapp", sha256: "ff" },
    })
    h.responses.app_install = result([
      {
        appId: "@scope/name",
        version: "1.2.0",
        dataDir: "/data/name",
        warnings: ["ui.tools entry resolves to no tool"],
        importBinding: { bound: [], warnings: ["import x not bound"] },
        unmetRequires: [{ id: "@scope/base", reason: "not-installed" }],
        services: { errors: [{ name: "api", error: "spawn failed" }] },
      },
    ])
    const { code, out } = await of(async () => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(0)
    expect(out).toContain("warning: ui.tools entry resolves to no tool")
    expect(out).toContain("warning: import x not bound")
    expect(out).toContain("unmet requirement: @scope/base (not-installed)")
    expect(out).toContain("service api not started: spawn failed")
    expect(out).toContain("run with --json for the full install record")
  })

  it("a clean install does not print the --json hint", async () => {
    catalogResponse({
      appId: "@scope/name",
      version: "1.2.0",
      tier: "bundle",
      origin: "default",
      installed: false,
      source: { kind: "agentapp", url: "https://releases.example/name-1.2.0.agentapp", sha256: "ff" },
    })
    const { out } = await of(async () => appModule!.runAppInstall(["@scope/name"]))
    expect(out).not.toContain("--json")
  })

  it("a git entry installs {url, ref, subdir, sha}, no allowBuild without the flag", async () => {
    catalogResponse({
      appId: "@scope/name",
      origin: "default",
      installed: false,
      source: { kind: "git", url: "https://github.com/scope/name", ref: "main", subdir: "app", sha: "abc123" },
    })
    const { code } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(0)
    expect(h.calls[2]!.arguments).toEqual({
      url: "https://github.com/scope/name",
      ref: "main",
      subdir: "app",
      sha: "abc123",
      catalogUrl: undefined,
    })
  })

  it("a showcase is not installed: a clear message with its addresses, no app_install call", async () => {
    catalogResponse({
      appId: "@scope/pro",
      installable: false,
      installed: false,
      origin: "config",
      catalogUrl: "https://shop.example.test/catalog.json",
      entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
      publisherCatalogUrl: "https://publisher.example.test/catalog.json",
    })
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/pro"]))
    expect(code).toBe(1)
    expect(err).toContain("is a listing with no package")
    expect(err).toContain("https://shop.example.test/buy")
    expect(err).toContain("https://publisher.example.test/catalog.json")
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog"])
  })

  it("--allow-build reaches the daemon for a git entry", async () => {
    catalogResponse({
      appId: "@scope/name",
      installed: false,
      source: { kind: "git", url: "https://github.com/scope/name", sha: "abc" },
    })
    await of(() => appModule!.runAppInstall(["@scope/name", "--allow-build"]))

    expect(h.calls[2]!.arguments).toMatchObject({ url: "https://github.com/scope/name", sha: "abc", allowBuild: true })
  })

  it("an existing path wins — no catalog call; a reachable daemon installs it", async () => {
    const dir = join(cwd, "@scope", "name")
    await mkdir(dir, { recursive: true })
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), APP_MD, "utf8")
    h.responses["app_install"] = result([{ appId: "@scope/name" }])

    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code, err).toBe(0)
    expect(h.calls.map((c) => c.name)).toEqual(["app_install"])
    expect(h.calls[0]!.arguments).toEqual({ dir: await realpath(dir) })
  })

  it.each(["default", "text", "json"])("installs a full record offline and reports the route in %s mode", async mode => {
    const dir = join(cwd, "@scope", "name")
    await mkdir(dir, { recursive: true })
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    const manifest = mode === "default"
      ? APP_MD
      : APP_MD.replace("workflows: []", "workflows: []\nui:\n  path: ui.html\n  linkRoute: telegram-allowed")
    await writeFile(join(dir, ".agentproto", "APP.md"), manifest, "utf8")
    if (mode !== "default") {
      await writeFile(join(dir, "ui.html"), "<p>Example</p>")
      await mkdir(join(home, ".agentproto"), { recursive: true })
      await writeFile(join(home, ".agentproto", "config.json"), '{"apps":{"linkPolicy":{"enabled":true}}}')
    }
    await mkdir(join(dir, ".agentproto", "agents", "worker"), { recursive: true })
    await writeFile(
      join(dir, ".agentproto", "agents", "worker", "AGENT.md"),
      "---\nschema: agent/v1\nid: worker\ndescription: A worker.\nmodel: claude-sonnet-5\n---\n\nWork.\n",
      "utf8",
    )
    h.connectError = new Error("ECONNREFUSED")

    const { code, out, err } = await of(() => appModule!.runAppInstall(["@scope/name", ...(mode === "json" ? ["--json"] : [])]))
    expect(code, err).toBe(0)
    expect(h.calls).toEqual([])
    if (mode === "json") {
      expect(JSON.parse(out)).toMatchObject({ appId: "@scope/name", linkRouteAdded: "telegram-allowed" })
    } else {
      expect(out).toContain("registered app '@scope/name'")
      if (mode === "text") expect(out).toContain("link route added: telegram-allowed")
      else expect(out).not.toContain("link route added")
    }
    const apps = (JSON.parse(await readFile(join(home, ".agentproto", "apps.json"), "utf8")) as { apps: Record<string, unknown>[] }).apps
    expect(apps[0]).toMatchObject({ appId: "@scope/name", agents: [{ id: "worker" }], workflows: [] })
    expect(apps[0]).not.toHaveProperty("linkRouteAdded")
  })

  it("an entry without its digest / commit pin is refused, never installed unverified", async () => {
    catalogResponse({
      appId: "@scope/name",
      installed: false,
      source: { kind: "agentapp", url: "https://releases.example/name-1.2.0.agentapp" },
    })
    const bundle = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(bundle.code).toBe(1)
    expect(bundle.err).toContain("no sha256 pin")
    catalogResponse({ appId: "@scope/name", installed: false, source: { kind: "git", url: "https://github.com/scope/name" } })
    const git = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(git.code).toBe(1)
    expect(git.err).toContain("no sha pin")
    expect(h.calls.map(c => c.name)).not.toContain("app_install")
  })

  it("an unknown appId errors with the catalog hint", async () => {
    catalogResponse(null)
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(1)
    expect(err).toContain("no catalog entry named '@scope/name'")
    expect(err).toContain("agentproto app catalog")
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog"])
  })

  it("an unreachable daemon surfaces as a catalog error", async () => {
    h.responses.app_catalog = new Error("connect ECONNREFUSED")
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(1)
    expect(err).toContain("could not reach the daemon")
  })

  it("an entry with no remote source is refused", async () => {
    catalogResponse({
      appId: "@scope/name",
      installed: false,
      dir: "/some/dir",
      source: { kind: "local" },
    })
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(1)
    expect(err).toContain("no remote source")
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog"])
  })

  it("a non-appId missing path keeps the old not-an-app flow (no catalog)", async () => {
    const { code, err } = await of(() => appModule!.runAppInstall(["./nope"]))
    expect(code).toBe(2)
    expect(err).toContain("is not an agentproto app")
    expect(h.calls).toEqual([])
  })

  const ENTRY = {
    appId: "@scope/name",
    version: "1.0.0",
    origin: "default",
    catalogUrl: "https://catalog.example/apps.json",
    installed: false,
    source: { kind: "agentapp", url: "https://releases.example/name.agentapp", sha256: "ff" },
  }
  const PLAN = {
    root: "@scope/name",
    installable: true,
    planToken: "tok",
    steps: [
      { appId: "@scope/base", version: "1.0.0", origin: "https://catalog.example/apps.json", requiredBy: ["@scope/name"] },
      { appId: "@scope/name", version: "1.0.0", origin: "https://catalog.example/apps.json", requiredBy: [] },
    ],
  }

  it("an app that requires others: --yes shows the plan and installs exactly it, not the app alone", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([PLAN])
    h.responses.app_install_plan_apply = result([{ installed: [{ appId: "@scope/base" }, { appId: "@scope/name" }], skipped: [] }])
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
    expect(code).toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan", "app_install_plan_apply"])
    expect(h.calls[1]!.arguments).toEqual({ appId: "@scope/name", catalogUrl: "https://catalog.example/apps.json" })
    expect(h.calls[2]!.arguments).toEqual({ planToken: "tok" })
    expect(err).toContain("Will also install")
    expect(err).toContain("@scope/base 1.0.0")
  })

  it("--json with a dependency plan prints the raw { installed, skipped } answer", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([PLAN])
    const applied = { installed: [{ appId: "@scope/base" }, { appId: "@scope/name" }], skipped: [] }
    h.responses.app_install_plan_apply = result([applied])
    const { code, out } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes", "--json"]))
    expect(code).toBe(0)
    expect(JSON.parse(out.split("\n").filter(l => l.startsWith("{")).join(""))).toEqual(applied)
  })

  it("without --yes and without a terminal nothing is installed, and it says how to go on", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([PLAN])
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(1)
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan"])
    expect(err).toContain("pass --yes to accept this plan, or --no-dependencies")
  })

  it("--no-dependencies installs the app alone and never asks for a plan", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([PLAN])
    const { code } = await of(() => appModule!.runAppInstall(["@scope/name", "--no-dependencies"]))
    expect(code).toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install"])
  })

  it("an app that adds nothing installs as it always did", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([{ root: "@scope/name", installable: true, planToken: "t", steps: [PLAN.steps[1]] }])
    const { code } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(0)
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan", "app_install"])
  })

  it("a failed step prints what the daemon removed and what it left in place", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([PLAN])
    h.responses.app_install_plan_apply = result(
      [{ error: 'app_install_plan_apply: step 2 of 2 ("@scope/name") failed: boom. Removed again: @scope/base. Nothing was installed.', errorCode: "step-failed", dataKept: ["/data/base"] }],
      true,
    )
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
    expect(code).toBe(1)
    expect(err).toContain("Nothing was installed.")
    expect(err).toContain("Data folders left where they are, nothing of yours was deleted: /data/base.")
  })

  it("a plan that cannot be installed is shown and nothing is installed", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([
      { root: "@scope/name", installable: false, steps: [], problems: [{ code: "not-found", appId: "@scope/base", message: 'No catalog lists "@scope/base", required by "@scope/name".' }] },
    ])
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
    expect(code).toBe(1)
    expect(err).toContain('No catalog lists "@scope/base"')
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan"])
  })

  it("a daemon that does not know the plan tool gets the install it always got", async () => {
    catalogResponse(ENTRY)
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name"]))
    expect(code).toBe(0)
    expect(withoutTargetLines(err)).toBe(bundleNotice("name.agentapp"))
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan", "app_install"])
  })

  it("any other failure to get the plan is shown and installs nothing", async () => {
    for (const failure of [new Error("connect ECONNRESET"), result([{ error: "app_install_plan: catalog unreachable" }], true)]) {
      h.calls.length = 0
      catalogResponse(ENTRY)
      h.responses.app_install_plan = failure
      const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
      expect(code).toBe(1)
      expect(err).toContain("could not read the install plan")
      expect(err).toContain("Nothing was installed.")
      expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan"])
    }
  })

  it("an answer that is not a plan is shown as unreadable and installs nothing", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result(["not a plan"])
    const { code, err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
    expect(code).toBe(1)
    expect(err).toContain("could not be read")
    expect(h.calls.map(c => c.name)).toEqual(["app_catalog", "app_install_plan"])
  })

  it("the warnings of the plan are shown with it", async () => {
    catalogResponse(ENTRY)
    h.responses.app_install_plan = result([{ ...PLAN, warnings: ["catalog https://other.example/c.json could not be read"] }])
    h.responses.app_install_plan_apply = result([{ installed: [], skipped: [] }])
    const { err } = await of(() => appModule!.runAppInstall(["@scope/name", "--yes"]))
    expect(err).toContain("Warning: catalog https://other.example/c.json could not be read")
  })
})
