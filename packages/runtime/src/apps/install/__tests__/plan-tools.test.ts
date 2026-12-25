import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, describe, expect, it } from "vitest"
import type { AppCatalogEntry } from "../../catalog.js"
import { createAppRegistry } from "../../registry.js"
import type { RemoteCatalogEntryRef } from "../catalog-entries.js"
import { registerInstallPlanTools, type InstallPlanToolsDeps } from "../plan-tools.js"
import type { InstallPreflightCheck } from "../preflight.js"

const URL_A = "https://catalog.example/app-catalog.json"
const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

const entry = (appId: string, version: string, dependencies?: { id: string }[]): AppCatalogEntry => ({
  appId,
  version,
  ...(dependencies ? { dependencies } : {}),
  source: { kind: "agentapp", url: `https://example.test/${appId.split("/")[1]}.agentapp`, sha256: "a".repeat(64), version },
})
const remote: RemoteCatalogEntryRef[] = [entry("@acme/app", "1.0.0", [{ id: "@acme/base" }]), entry("@acme/base", "1.0.0"), entry("@acme/lonely", "1.0.0", [{ id: "@acme/gone" }])].map(e => ({
  entry: e,
  origin: "config",
  catalogUrl: URL_A,
  stale: false,
}))

function setup(preflightChecks: readonly InstallPreflightCheck[] = []) {
  const appRegistry = createAppRegistry({})
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>>()
  const server = { tool: (name: string, _d: string, _s: unknown, h: never) => void handlers.set(name, h) } as unknown as McpServer
  const deps: InstallPlanToolsDeps = {
    appRegistry,
    loadRemoteCatalogEntries: async () => ({ remoteEntries: remote, warnings: [] }),
    loadLocalCatalog: async () => ({ apps: [] }),
    preflightChecks,
  }
  registerInstallPlanTools(server, deps)
  const call = async (input: Record<string, unknown>) => {
    const res = await (handlers.get("app_install_plan") as (i: Record<string, unknown>) => ReturnType<NonNullable<ReturnType<typeof handlers.get>>>)(input)
    return { isError: res.isError === true, body: JSON.parse(res.content[0]?.text ?? "null") }
  }
  return { appRegistry, call }
}

describe("app_install_plan tool", () => {
  it("an installable plan lists the steps; the registry is untouched", async () => {
    const { appRegistry, call } = setup()
    const before = JSON.stringify(appRegistry.listApps())
    const { body } = await call({ appId: "@acme/app" })
    expect(body.installable).toBe(true)
    expect(body.steps.map((s: { appId: string }) => s.appId)).toEqual(["@acme/base", "@acme/app"])
    expect(JSON.stringify(appRegistry.listApps())).toBe(before)
  })

  it("a plan with a problem is not installable", async () => {
    const { body } = await setup().call({ appId: "@acme/lonely" })
    expect(body.installable).toBe(false)
    expect(body.problems[0]).toMatchObject({ code: "not-found", appId: "@acme/gone" })
  })

  it("a refusing check gives a `refused` problem with its refusalCode", async () => {
    const deny: InstallPreflightCheck = async () => [{ appId: "@acme/base", code: "acme-denied", reason: "not allowed" }]
    const { body } = await setup([deny]).call({ appId: "@acme/app" })
    expect(body.installable).toBe(false)
    expect(body.problems).toEqual([{ code: "refused", appId: "@acme/base", refusalCode: "acme-denied", message: '"@acme/base" cannot be installed: not allowed' }])
  })

  it("refuses `appId` and `dir` together, or neither", async () => {
    const { call } = setup()
    expect((await call({ appId: "@acme/app", dir: "/x" })).isError).toBe(true)
    expect((await call({})).isError).toBe(true)
  })

  it("plans a local directory, and reads only YAML front matter", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-tools-"))
    roots.push(root)
    const write = async (name: string, md: string) => {
      const dir = join(root, name)
      await mkdir(join(dir, ".agentproto"), { recursive: true })
      await writeFile(join(dir, ".agentproto", "APP.md"), md)
      return dir
    }
    const { call } = setup()
    const ok = await write("ok", "---\nid: '@acme/local'\nversion: 0.1.0\nrequires:\n  - '@acme/base'\n---\n# App\n")
    const good = await call({ dir: ok })
    expect(good.body.steps.map((s: { appId: string }) => s.appId)).toEqual(["@acme/base", "@acme/local"])

    const other = await write("other", '---js\n({ id: "@acme/js" })\n---\n# App\n')
    const bad = await call({ dir: other })
    expect(bad.body.installable).toBe(false)
    expect(bad.body.problems[0].code).toBe("unreadable")
    const lead = await write("lead", "\n---\nid: '@acme/lead'\n---\n")
    expect((await call({ dir: lead })).body.problems[0].code).toBe("unreadable")
  })

  describe("a local app folder", () => {
    const planOf = async (header: string) => {
      const root = await mkdtemp(join(tmpdir(), "plan-local-"))
      roots.push(root)
      const dir = join(root, "app")
      await mkdir(join(dir, ".agentproto"), { recursive: true })
      await writeFile(join(dir, ".agentproto", "APP.md"), header)
      return (await setup().call({ dir })).body
    }

    it("a malformed requires is a problem, and the plan is not installable", async () => {
      for (const requires of [
        "requires:\n  apps:\n    - id: ''\n",
        "requires:\n  apps:\n    - id: '@acme/base'\n      version: 'not a range'\n",
        "requires:\n  apps:\n    - '@acme/base'\n    - '@acme/base'\n",
        "requires:\n  - id: '@acme/base'\n",
        "requires: '@acme/base'\n",
        "requires:\n",
      ]) {
        const body = await planOf(`---\nid: '@acme/local'\nversion: 1.0.0\n${requires}---\n# App\n`)
        expect(body.installable, requires).toBe(false)
        expect(body.problems[0].code, requires).toBe("unreadable")
        expect(body.problems[0].message, requires).toContain("Cannot read the app at")
        expect(body.planToken).toBeUndefined()
      }
    })

    it("a header the shared reader accepts is read: a byte order mark, ---yaml; one without a header is unreadable", async () => {
      const md = "id: '@acme/local'\nversion: 1.0.0\nrequires:\n  - '@acme/base'\n"
      const bom = await planOf(`\ufeff---\n${md}---\n# App\n`)
      expect(bom.steps.map((s: { appId: string }) => s.appId)).toEqual(["@acme/base", "@acme/local"])
      const yaml = await planOf(`---yaml\n${md}---\n# App\n`)
      expect(yaml.steps.map((s: { appId: string }) => s.appId)).toEqual(["@acme/base", "@acme/local"])
      const none = await planOf("# App without a header\n")
      expect(none.installable).toBe(false)
      expect(none.problems[0].code).toBe("unreadable")
    })
  })
})
