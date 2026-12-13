import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { parseMcpServerEntry } from "../mcp/discovery.js"
import { resolveImportConnection } from "../mcp/import-resolve.js"
import * as workspacesConfig from "../config/workspaces-config.js"
import { loadImportedMcps, saveImportedMcps, sessionsUsingMcpImport, type ImportedMcpEntry } from "../mcp/imports.js"

const entry: ImportedMcpEntry = {
  id: "fixture:global:test",
  alias: "test",
  addedAt: "2026-01-01T00:00:00Z",
  snapshot: { id: "fixture:global:test", name: "test", source: "workspace", scope: "global", type: "stdio" },
}

it("rejects fixtures at the real registry path before writing", async () => {
  const path = join(homedir(), ".agentproto", "imported-mcps.json")
  await expect(saveImportedMcps({ version: 1, imports: [entry] }, path)).rejects.toThrow("Refusing to write MCP fixtures")
})

it("backs up the original registry before shrinking it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-import-store-"))
  vi.stubEnv("AGENTPROTO_HOME", dir)
  try {
    const path = join(dir, "imported-mcps.json")
    await saveImportedMcps({ version: 1, imports: [entry] })
    expect(await loadImportedMcps()).toEqual({ version: 1, imports: [entry] })
    const original = await readFile(path, "utf8")
    await saveImportedMcps({ version: 1, imports: [] })
    const backups = (await readdir(dir)).filter(name => name.startsWith("imported-mcps.json.bak-"))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(dir, backups[0]!), "utf8")).toBe(original)
    expect((await stat(join(dir, backups[0]!))).mode & 0o777).toBe(0o600)
    expect(await loadImportedMcps()).toEqual({ version: 1, imports: [] })
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it("recognizes active native mounts by import ID", () => {
  const ref = `http://127.0.0.1:8080/mcp/imported/${encodeURIComponent(entry.id)}?callerSessionId=live`
  expect(sessionsUsingMcpImport(entry.id, [
    { id: "live", status: "running", mcpServers: [{ name: "alias", transport: "http", ref }] },
    { id: "ended", status: "exited", mcpServers: [{ name: "alias", transport: "http", ref }] },
    { id: "other", status: "running", mcpServers: [{ name: "test", transport: "http", ref: "http://localhost/mcp" }] },
  ])).toEqual(["live"])
})

it("anchors legacy and explicit relative stdio working directories to the source workspace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-import-cwd-"))
  const loadWorkspaces = vi.spyOn(workspacesConfig, "loadWorkspacesConfig").mockResolvedValue({
    version: 1,
    workspaces: [{ slug: "example", path: dir, addedAt: entry.addedAt, updatedAt: entry.addedAt }],
  })
  try {
    for (const cwd of [undefined, "server", tmpdir()]) {
      const snapshot = parseMcpServerEntry({
        source: "workspace", scope: "workspace:example", name: "test",
        raw: { command: "node", args: ["./server.mjs"], cwd },
      })
      const { config } = await resolveImportConnection({ ...entry, snapshot: snapshot! })
      expect(config.cwd).toBe(cwd === tmpdir() ? tmpdir() : join(dir, cwd ?? "."))
      expect(config.args).toEqual(["./server.mjs"])
    }
  } finally {
    loadWorkspaces.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it("anchors an explicit relative stdio directory to the discovered project", async () => {
  const projectPath = join(tmpdir(), "mcp-import-project")
  const snapshot = parseMcpServerEntry({
    source: "claude-code", scope: `project:${projectPath}`, name: "test",
    raw: { command: "node", args: ["./server.mjs"], cwd: "server" },
  })
  const { config } = await resolveImportConnection({ ...entry, snapshot: snapshot! })
  expect(config.cwd).toBe(join(projectPath, "server"))
})
