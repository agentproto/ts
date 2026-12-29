/**
 * E5 catalogue tools: created tools (`.authoring.json` + TOOL.md) and
 * app-bundled tools read entry by entry, paired driver summary (kind,
 * supported, secret names only), malformed manifest isolated, read-only
 * (no writes: mtime/content unchanged), path redaction and full.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { buildCapabilitiesCatalog } from "../catalog/builder.js"
import type { CatalogDeps } from "../catalog/types.js"

const write = (file: string, content: string): string => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, content)
  return file
}

const toolDoc = (id: string, extra = "") =>
  [
    "---",
    "schema: agentproto/tool/v1",
    `id: ${id}`,
    `name: ${id} name`,
    `description: ${id} description`,
    "version: 1.0.0",
    "approval: always",
    "inputs:",
    "  type: object",
    "  properties: {}",
    "outputs:",
    "  type: object",
    "  properties: {}",
    ...(extra ? [extra] : []),
    "---",
    "",
    `# ${id}`,
    "",
    "Body.",
    "",
  ].join("\n")

const driverDoc = (id: string, toolId: string, kind: string, extra: string[] = []) =>
  [
    "---",
    "schema: agentproto/driver/v1",
    `id: ${id}`,
    `name: ${id} driver`,
    `description: ${id} description`,
    "version: 1.0.0",
    `kind: ${kind}`,
    "implements:",
    `  - tool: ${toolId}`,
    '    version: "^1.0.0"',
    ...extra,
    "---",
    "",
    `# ${id}`,
    "",
    "Driver body.",
    "",
  ].join("\n")

const marker = (creatorAgent = "builder", createdAt = "2026-12-28T09:00:00.000Z") =>
  JSON.stringify({ by: "create_tool", createdAt, creatorAgent }, null, 2) + "\n"

let ws: string
let appDir: string

function deps(extra: Partial<CatalogDeps> = {}): CatalogDeps {
  return {
    workspace: ws,
    appRegistry: {
      listApps: () => [{ appId: "@acme/notes", dir: appDir } as never],
    },
    listRegisteredToolIds: async () => [],
    loadImportedMcps: async () => ({ version: 1, imports: [] }),
    discoverMcps: async () => [],
    loadConfig: async () => ({}) as never,
    loadBundles: async () => ({ version: 1, bundles: [] }),
    now: () => new Date("2026-12-28T12:00:00.000Z"),
    ...extra,
  }
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "cap-catalog-tools-"))
  appDir = mkdtempSync(join(tmpdir(), "cap-catalog-app-"))

  // Created tool with a paired cli driver, secret names, hidden cli config and an aux file.
  write(join(ws, ".agentproto/tools/count-lines/TOOL.md"), toolDoc("count-lines"))
  write(join(ws, ".agentproto/tools/count-lines/.authoring.json"), marker())
  write(join(ws, ".agentproto/tools/count-lines/script.mjs"), "console.log('aux')\n")
  write(
    join(ws, ".agentproto/drivers/count-lines/DRIVER.md"),
    driverDoc("count-lines", "count-lines", "cli", [
      "auth:",
      "  state:",
      "    env: [SECRET_TOKEN]",
      "metadata:",
      "  cli:",
      "    bin: /opt/hidden-cli-bin",
      "    argv: [\"--hidden-cli-arg\"]",
    ]),
  )

  // Created tool with no driver -> error.
  write(join(ws, ".agentproto/tools/no-driver/TOOL.md"), toolDoc("no-driver"))
  write(join(ws, ".agentproto/tools/no-driver/.authoring.json"), marker())

  // Driver kind mcp -> present but not executable.
  write(join(ws, ".agentproto/tools/mcp-tool/TOOL.md"), toolDoc("mcp-tool"))
  write(join(ws, ".agentproto/tools/mcp-tool/.authoring.json"), marker())
  write(join(ws, ".agentproto/drivers/mcp-tool/DRIVER.md"), driverDoc("mcp-tool", "mcp-tool", "mcp"))

  // Malformed tool manifest isolated from the others.
  write(join(ws, ".agentproto/tools/broken/TOOL.md"), "not a manifest")
  write(join(ws, ".agentproto/tools/broken/.authoring.json"), marker())

  // Malformed driver for a valid created tool.
  write(join(ws, ".agentproto/tools/bad-driver/TOOL.md"), toolDoc("bad-driver"))
  write(join(ws, ".agentproto/tools/bad-driver/.authoring.json"), marker())
  write(join(ws, ".agentproto/drivers/bad-driver/DRIVER.md"), "not a driver manifest")

  // cli driver without metadata.cli.bin is not supported/executable.
  write(join(ws, ".agentproto/tools/no-bin/TOOL.md"), toolDoc("no-bin"))
  write(join(ws, ".agentproto/tools/no-bin/.authoring.json"), marker())
  write(join(ws, ".agentproto/drivers/no-bin/DRIVER.md"), driverDoc("no-bin", "no-bin", "cli"))

  // Workspace hand-authored tool without a marker -> provenance workspace.
  write(join(ws, ".agentproto/tools/manual/TOOL.md"), toolDoc("manual"))
  write(
    join(ws, ".agentproto/drivers/manual/DRIVER.md"),
    driverDoc("manual", "manual", "cli", ["metadata:", "  cli:", "    bin: node", "    argv: [x.js]"]),
  )

  // App tool paired with a driver whose id/folder differ and whose implements uses the documented path form.
  write(join(appDir, ".agentproto/tools/note-search/TOOL.md"), toolDoc("note-search"))
  write(
    join(appDir, ".agentproto/drivers/note-http/DRIVER.md"),
    driverDoc("note-http", "./tools/note-search/TOOL.md", "http", [
      "auth:",
      "  state:",
      "    env: [NOTES_KEY]",
      "metadata:",
      "  http:",
      "    baseUrl: https://hidden.internal/mcp",
      "    default_headers:",
      "      Authorization: Bearer hidden-token",
    ]),
  )
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
  rmSync(appDir, { recursive: true, force: true })
})

describe("capabilities catalogue — tools and paired drivers", () => {
  it("lists created, workspace and app tools with paired driver detail, errors isolated and no secret path leak", async () => {
    const files = [
      join(ws, ".agentproto/tools/count-lines/TOOL.md"),
      join(ws, ".agentproto/tools/count-lines/.authoring.json"),
      join(ws, ".agentproto/tools/count-lines/script.mjs"),
      join(ws, ".agentproto/drivers/count-lines/DRIVER.md"),
      join(appDir, ".agentproto/tools/note-search/TOOL.md"),
      join(appDir, ".agentproto/drivers/note-http/DRIVER.md"),
    ]
    const before = files.map(file => ({ file, content: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs }))

    const catalog = await buildCapabilitiesCatalog(deps())
    const byKey = new Map(catalog.items.map(item => [item.key, item]))

    expect(catalog.version).toBe(3)
    expect(catalog.counts.tool).toBe(8)
    expect(catalog.blocks.tools.errors?.map(e => e.tool).sort()).toEqual([
      "bad-driver",
      "broken",
      "mcp-tool",
      "no-bin",
      "no-driver",
    ])

    const created = byKey.get("tool:created:count-lines")!
    expect(created).toMatchObject({
      kind: "tool",
      ref: { kind: "tool", source: "created", id: "count-lines" },
      name: "count-lines name",
      status: { state: "active" },
      source: { scope: "workspace", origin: "manifest" },
      details: {
        provenance: "created",
        approval: "always",
        version: "1.0.0",
        creatorAgent: "builder",
        createdAt: "2026-12-28T09:00:00.000Z",
        hasAuxFiles: true,
        driverKind: "cli",
        driverKey: "driver:created:count-lines",
        driver: { id: "count-lines", kind: "cli", supported: true, implements: ["count-lines"], secretNames: ["SECRET_TOKEN"] },
      },
    })
    expect(byKey.get("tool:created:no-driver")).toMatchObject({ status: { state: "error" } })
    expect(String(byKey.get("tool:created:no-driver")!.status.reason)).toContain("no driver implements tool 'no-driver'")

    const mcp = byKey.get("tool:created:mcp-tool")!
    expect(mcp.status.state).toBe("error")
    expect(String(mcp.status.reason)).toContain("mcp")
    expect(mcp).toMatchObject({ details: { driverKind: "mcp", driver: { kind: "mcp", supported: false } } })

    const broken = byKey.get("tool:created:broken")!
    expect(broken.status.state).toBe("error")
    expect(broken.details.invalid).toBe(true)

    const noBin = byKey.get("tool:created:no-bin")!
    expect(noBin.status.state).toBe("error")
    expect(String(noBin.status.reason)).toContain("metadata.cli.bin")
    expect(noBin).toMatchObject({ details: { driverKind: "cli", driver: { kind: "cli", supported: false } } })

    const badDriver = byKey.get("tool:created:bad-driver")!
    expect(badDriver.status.state).toBe("error")
    expect(String(badDriver.status.reason)).toContain("could not be parsed")

    const manual = byKey.get("tool:workspace:manual")!
    expect(manual).toMatchObject({ status: { state: "active" }, details: { provenance: "workspace" } })

    const appTool = byKey.get(`tool:app:${encodeURIComponent("@acme/notes")}:note-search`)!
    expect(appTool).toMatchObject({
      kind: "tool",
      ref: { kind: "tool", source: "app", id: "note-search", appId: "@acme/notes" },
      status: { state: "active" },
      source: { scope: "app", ownerId: "@acme/notes", origin: "manifest" },
      details: {
        provenance: "app",
        driverKind: "http",
        driverKey: "driver:%40acme%2Fnotes:note-http",
        driver: { id: "note-http", kind: "http", supported: true, implements: ["note-search"], secretNames: ["NOTES_KEY"] },
      },
    })

    const json = JSON.stringify(catalog)
    expect(json).not.toContain("/opt/hidden-cli-bin")
    expect(json).not.toContain("--hidden-cli-arg")
    expect(json).not.toContain("https://hidden.internal")
    expect(json).not.toContain("hidden-token")
    expect(json).not.toContain(ws)
    expect(json).not.toContain(appDir)
    expect(json).not.toMatch(/"(bin|argv|baseUrl|headers|metadata)"/)

    // Read-only: no file content or mtime changed.
    for (const snapshot of before) {
      expect(readFileSync(snapshot.file, "utf8")).toBe(snapshot.content)
      expect(statSync(snapshot.file).mtimeMs).toBe(snapshot.mtimeMs)
    }

    const full = await buildCapabilitiesCatalog(deps({ full: true }))
    expect(JSON.stringify(full)).toContain(join(ws, ".agentproto/tools/count-lines/TOOL.md"))
    expect(JSON.stringify(full)).toContain(join(appDir, ".agentproto/drivers/note-http/DRIVER.md"))
  })

  it("keeps a failing app registry isolated from workspace tools", async () => {
    const catalog = await buildCapabilitiesCatalog(
      deps({
        appRegistry: {
          listApps: () => {
            throw new Error("apps.json corrupt")
          },
        },
        workflowDefinitionSources: {
          apps: () => [],
          workspaces: () => [],
          homeDir: () => join(ws, "home"),
        },
      }),
    )
    expect(catalog.blocks.tools.error).toContain("apps.json corrupt")
    expect(catalog.items.some(i => i.key === "tool:created:count-lines" && i.status.state === "active")).toBe(true)
    expect(catalog.blocks.workflows.error).toBeUndefined()
    expect(catalog.blocks.mcp.error).toBeUndefined()
  })
})
