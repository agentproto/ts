import { mkdtemp, stat, writeFile, readFile, chmod, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { IMPORTED_MCPS_PATH, registerLocalBrowser, unregisterLocalBrowser } from "../register.js"

const opts = (importsPath: string) => ({
  userDataDir: "/tmp/ud",
  profileDirectory: "Default",
  chromeMcpBin: "/tmp/chrome-devtools-mcp",
  importsPath,
})

describe("imported-mcps.json file mode", () => {
  it("register writes 0600, even over a pre-existing 0644 file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lb-register-"))
    const path = join(dir, "imported-mcps.json")
    await writeFile(path, JSON.stringify({ version: 1, imports: [] }))
    await chmod(path, 0o644)
    await registerLocalBrowser(opts(path))
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
  it("unregister rewrites 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lb-unregister-"))
    const path = join(dir, "imported-mcps.json")
    await registerLocalBrowser(opts(path))
    await chmod(path, 0o644)
    const r = await unregisterLocalBrowser(path)
    expect(r.removed).toBe(1)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})

describe("preserves P1 fields on other entries", () => {
  const other = {
    id: "claude-code:global:acme",
    alias: "acme",
    addedAt: "2026-01-01T00:00:00.000Z",
    origin: { kind: "claude-code", scope: "global", name: "acme" },
    resolve: "live",
    secretRefs: {
      headers: { Authorization: "agentproto/mcp-import/claude-code:global:acme#header:Authorization" },
    },
    snapshot: {
      id: "claude-code:global:acme",
      source: "claude-code",
      scope: "global",
      name: "acme",
      type: "http",
      url: "https://example.test/mcp",
      headers: { Authorization: "<secretRef>" },
    },
  }
  it("register keeps origin/resolve/secretRefs of other entries verbatim", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lb-p1-"))
    const path = join(dir, "imported-mcps.json")
    await writeFile(path, JSON.stringify({ version: 1, imports: [other] }))
    await registerLocalBrowser(opts(path))
    const after = JSON.parse(await readFile(path, "utf8"))
    expect(after.version).toBe(1)
    expect(after.imports.find((e: { id: string }) => e.id === other.id)).toEqual(other)
    const mine = after.imports.find((e: { id: string }) => e.id.startsWith("plugin:local-browser:"))
    expect(mine.resolve).toBe("snapshot")
    expect(mine.origin.kind).toBe("plugin")
  })
  it("unregister keeps them too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lb-p1u-"))
    const path = join(dir, "imported-mcps.json")
    await writeFile(path, JSON.stringify({ version: 1, imports: [other] }))
    await registerLocalBrowser(opts(path))
    await unregisterLocalBrowser(path)
    const after = JSON.parse(await readFile(path, "utf8"))
    expect(after.imports).toEqual([other])
  })
})

it("uses the overridden registry and backs it up before unregistering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lb-import-home-"))
  vi.stubEnv("AGENTPROTO_HOME", dir)
  try {
    const path = IMPORTED_MCPS_PATH()
    expect(path).toBe(join(dir, "imported-mcps.json"))
    await registerLocalBrowser({ ...opts(path), importsPath: undefined })
    const original = await readFile(path, "utf8")
    await unregisterLocalBrowser()
    const backups = (await readdir(dir)).filter(name => name.startsWith("imported-mcps.json.bak-"))
    expect(backups).toHaveLength(1)
    const backup = join(dir, backups[0]!)
    expect(await readFile(backup, "utf8")).toBe(original)
    expect((await stat(backup)).mode & 0o777).toBe(0o600)
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

describe("the environment the registered program gets", () => {
  it("is the basic one for a new or changed program, and kept for the same one registered before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lb-env-"))
    const path = join(dir, "imported-mcps.json")
    const read = async () => JSON.parse(await readFile(path, "utf8")).imports[0]
    await registerLocalBrowser(opts(path))
    const entry = await read()
    expect(entry.programEnv).toBe("declared")

    const { programEnv: _, ...before } = entry
    await writeFile(path, JSON.stringify({ version: 1, imports: [before] }))
    await registerLocalBrowser(opts(path))
    expect((await read()).programEnv).toBeUndefined()

    await registerLocalBrowser({ ...opts(path), chromeMcpBin: "/tmp/other-mcp" })
    expect((await read()).programEnv).toBe("declared")
  })
})
