import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { packApp } from "@agentproto/app"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppCatalogEntry } from "../../catalog.js"
import type { InstalledApp } from "../../registry.js"
import { registerAppProvisionTool, type AppProvisionToolContext } from "../provision-tool.js"

const CATALOG = "https://catalog.example/app-catalog.json"
const APP = "@acme/built"

describe("app_provision: when a build may run", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "provision-build-"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  /** An update on offer for `existing`, through a tool whose install function records the build flag it is given. */
  async function run(existing: Partial<InstalledApp> | undefined, kind: "agentapp" | "git"): Promise<boolean | undefined> {
    const src = join(root, "src")
    await mkdir(join(src, ".agentproto"), { recursive: true })
    await writeFile(join(src, ".agentproto", "APP.md"), `---\nid: '${APP}'\nname: Built\nversion: 2.0.0\n---\n# Built\n`)
    let entry: AppCatalogEntry
    if (kind === "agentapp") {
      const out = join(root, "built-2.0.0.agentapp")
      const { manifest } = await packApp({ appDir: src, out })
      entry = { appId: APP, version: "2.0.0", source: { kind: "agentapp", url: pathToFileURL(out).href, sha256: manifest.sha256, version: "2.0.0" } } as AppCatalogEntry
    } else {
      const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: src, encoding: "utf8" }).trim()
      git("init", "-q")
      git("add", "-A")
      git("commit", "-q", "-m", "app")
      entry = { appId: APP, version: "2.0.0", source: { kind: "git", url: pathToFileURL(src).href, sha: git("rev-parse", "HEAD") } } as AppCatalogEntry
    }
    const folder = join(root, "installed")
    await mkdir(folder, { recursive: true })
    const record = existing === undefined ? undefined : ({ appId: APP, dir: folder, version: "1.0.0", ...existing } as InstalledApp)
    let seen: boolean | undefined
    let handler: ((i: Record<string, unknown>) => Promise<unknown>) | undefined
    const server = { tool: (_n: string, _d: string, _s: unknown, h: never) => void (handler = h) } as unknown as McpServer
    const ctx = {
      appRegistry: { getApp: () => record, listApps: () => (record !== undefined ? [record] : []) },
      appsDir: join(root, "apps"),
      listRegisteredToolIds: async () => [],
      resolveAgentAdapter: undefined,
      ensureServices: async () => ({ started: [], skipped: [] }),
      importedTools: undefined,
      bindImportsAfterInstall: async () => undefined,
      workspacesConfigPath: undefined,
      onAppsChanged: undefined,
      performInstall: async () => ({ ok: false, error: "unused" }),
      resolveInstallDataDir: async () => ({ ok: true, dataDir: join(root, "data") }),
      installStaged: async (staged: { discard: () => Promise<void> }, _d: unknown, allowBuild?: boolean) => {
        seen = allowBuild
        await staged.discard()
        return { ok: false, error: "stop here" }
      },
      catalogEntries: async () => [{ entry, catalogUrl: CATALOG }],
    } as unknown as AppProvisionToolContext
    registerAppProvisionTool(server, ctx)
    await handler!({ appId: APP, catalogUrl: CATALOG })
    return seen
  }

  const git = (extra: Partial<InstalledApp> = {}): Partial<InstalledApp> => ({
    source: { kind: "git", url: "https://example.test/built.git", sha: "a".repeat(40), catalogId: { url: CATALOG, appId: APP } },
    ...extra,
  })

  it("an update of a git app installed with its build agreed may build, as app_resync does", async () => {
    expect(await run(git({ ui: { build: { command: "build" } } as never }), "git")).toBe(true)
  })

  it("an update of a git app with no recorded build, or of a bundle, never builds", async () => {
    expect(await run(git(), "git")).toBe(false)
    expect(
      await run({ source: { kind: "agentapp", url: "https://example.test/b.agentapp", sha256: "c".repeat(64), version: "1.0.0", catalogId: { url: CATALOG, appId: APP } }, ui: { build: { command: "build" } } as never }, "agentapp"),
    ).toBe(false)
  })

  it("a new install never builds", async () => {
    expect(await run(undefined, "agentapp")).toBe(false)
  })
})
