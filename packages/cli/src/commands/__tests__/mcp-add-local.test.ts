import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadImportedMcps, saveImportedMcps, withImportsLock } from "@agentproto/runtime/mcp-imports"
import { resolveImportConnection } from "@agentproto/runtime/mcp-import-resolve"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mcpAddLocal, parseAddLocalArgs, type McpAddLocalDeps } from "../mcp-add-local.js"

const SECRET = "Bearer test-local-secret-0123456789"

let home: string
let cwd: string
let file: string
let sourcePath: string
let output: string[]
let keychainCalls: number

function makeSource(overrides?: { url?: unknown; auth?: unknown; extra?: Record<string, unknown> }) {
  const auth = Object.prototype.hasOwnProperty.call(overrides ?? {}, "auth") ? overrides?.auth : SECRET
  return {
    mcpServers: {
      demo: {
        type: "http",
        url: overrides?.url ?? "http://127.0.0.1:43123/mcp",
        headers: auth === undefined ? {} : { Authorization: auth },
        ...(overrides?.extra ?? {}),
      },
    },
  }
}

async function writeSource(config: unknown, mode = 0o600): Promise<void> {
  await writeFile(sourcePath, JSON.stringify(config), { mode })
  await chmod(sourcePath, mode)
}

const deps = (): McpAddLocalDeps => ({
  home,
  cwd,
  uid: process.geteuid?.(),
  load: () => loadImportedMcps(file),
  save: c => saveImportedMcps(c, file),
  lock: fn => withImportsLock(fn, file),
  print: line => void output.push(line),
  file,
  interactive: true,
})

const run = (argv: string[]) => {
  const parsed = parseAddLocalArgs(argv)
  if ("error" in parsed) throw new Error(parsed.error)
  return mcpAddLocal(parsed, deps())
}

const exists = (path: string) => lstat(path).then(() => true, () => false)

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agp-mcp-add-local-"))
  cwd = await mkdtemp(join(tmpdir(), "agp-mcp-add-local-cwd-"))
  file = join(home, "imported-mcps.json")
  sourcePath = join(cwd, "source.json")
  output = []
  keychainCalls = 0
  vi.stubEnv("AGENTPROTO_HOME", home)
  await writeSource(makeSource())
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
  await rm(cwd, { recursive: true, force: true })
})

describe("mcp add-local outside a person's terminal", () => {
  for (const [who, facts] of [
    ["without a terminal", { interactive: false }],
    ["started by the daemon", { startedByDaemon: true }],
    ["inside a daemon session", { insideDaemonSession: true }],
  ] as const) {
    it(`is refused ${who}, and writes nothing`, async () => {
      const parsed = parseAddLocalArgs(["demo", "--from", "source.json", "--allow-tools", "a,b"])
      if ("error" in parsed) throw new Error(parsed.error)
      await expect(mcpAddLocal(parsed, { ...deps(), ...facts })).rejects.toThrow(
        /nothing was saved[^\n]*\n  agentproto mcp add-local demo --from \S+source\.json --allow-tools a,b$/,
      )
      expect(await exists(file)).toBe(false)
      expect(await exists(join(home, "mcp-credentials"))).toBe(false)
      expect(output).toEqual([])
    })
  }
})

describe("mcp add-local", () => {
  it("accepts wildcard allow-tools patterns", () => {
    const parsed = parseAddLocalArgs(["demo", "--from", "source.json", "--allow-tools", "*,*_issue,_tool"])
    expect(parsed).toMatchObject({ alias: "demo", allowTools: ["*", "*_issue", "_tool"] })
  })

  it("imports a loopback config and resolveImportConnection returns the Authorization header", async () => {
    const r = await run(["demo", "--from", sourcePath, "--allow-tools", "search,read,*_issue,*"])
    expect(r.credentialPath).toBe(join(home, "mcp-credentials", "demo.json"))

    const imports = await loadImportedMcps(file)
    expect(imports.imports).toHaveLength(1)
    const entry = imports.imports[0]!
    expect(entry).toMatchObject({
      id: "manual:cli:demo",
      alias: "demo",
      resolve: "snapshot",
      subsession: "aip-59",
      snapshot: { type: "http", url: "http://127.0.0.1:43123/mcp", name: "demo" },
      secretRefs: { headers: { Authorization: "host-file:demo" } },
      allowTools: ["search", "read", "*_issue", "*"],
    })
    expect(JSON.stringify(imports)).not.toContain(SECRET)

    const resolved = await resolveImportConnection(entry, {
      resolveMcpSecret: async () => {
        keychainCalls++
        return "SHOULD_NOT_BE_USED"
      },
    })
    expect(resolved.config.headers?.Authorization).toBe(SECRET)
    expect(keychainCalls).toBe(0)
  })

  it("never exposes the bearer in output, errors, or saved imports and never calls keychain", async () => {
    const d = deps()
    d.lock = async <T>(fn: () => Promise<T>) => {
      throw new Error("lock failed")
    }
    const parsed = parseAddLocalArgs(["demo", "--from", sourcePath])
    if ("error" in parsed) throw new Error(parsed.error)
    await expect(mcpAddLocal(parsed, d)).rejects.toThrow("lock failed")
    expect(output.join("\n")).not.toContain(SECRET)
    expect(await exists(file)).toBe(false)

    const bad = { ...parsed, from: join(cwd, "missing.json") }
    const err = await mcpAddLocal(bad, deps()).then(() => "", (e: Error) => e.message)
    expect(err).not.toContain(SECRET)
    expect(output.join("\n")).not.toContain(SECRET)
  })

  it("creates credential dir/file with mode 0700/0600 and leaves no temp file", async () => {
    await run(["demo", "--from", sourcePath])
    const dir = join(home, "mcp-credentials")
    const cred = join(dir, "demo.json")
    const dirStat = await lstat(dir)
    const credStat = await lstat(cred)
    expect(dirStat.isDirectory()).toBe(true)
    expect(credStat.isFile()).toBe(true)
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(credStat.mode & 0o777).toBe(0o600)
    const names = (await (await import("node:fs/promises")).readdir(dir))
    expect(names).toEqual(["demo.json"])
  })

  it("refuses unsafe source/config cases without writing", async () => {
    const cases: Array<{ name: string; prepare: () => Promise<void>; message: RegExp }> = [
      {
        name: "mode 0644",
        prepare: async () => writeSource(makeSource(), 0o644),
        message: /mode 0600/,
      },
      {
        name: "symlink",
        prepare: async () => {
          await rm(sourcePath, { force: true })
          const real = join(cwd, "real.json")
          await writeFile(real, JSON.stringify(makeSource()), { mode: 0o600 })
          await chmod(real, 0o600)
          await symlink(real, sourcePath)
        },
        message: /symbolic link/,
      },
      {
        name: "invalid json",
        prepare: async () => {
          await writeFile(sourcePath, "{", { mode: 0o600 })
          await chmod(sourcePath, 0o600)
        },
        message: /not valid JSON/,
      },
      {
        name: "non-loopback url",
        prepare: async () => writeSource(makeSource({ url: "https://example.com/mcp" })),
        message: /loopback/,
      },
      {
        name: "localhost url",
        prepare: async () => writeSource(makeSource({ url: "http://localhost:43123/mcp" })),
        message: /loopback/,
      },
      {
        name: "secret query param in url",
        prepare: async () => writeSource(makeSource({ url: "http://127.0.0.1:43123/mcp?access_token=abc123secret" })),
        message: /must not contain secrets/,
      },
      {
        name: "non-http transport type",
        prepare: async () => writeSource({ mcpServers: { demo: { type: "sse", url: "http://127.0.0.1:43123/mcp", headers: { Authorization: SECRET } } } }),
        message: /http transport/,
      },
      {
        name: "extra headers",
        prepare: async () => writeSource({ mcpServers: { demo: { type: "http", url: "http://127.0.0.1:43123/mcp", headers: { Authorization: SECRET, "X-Api-Key": "x" } } } }),
        message: /unsupported headers/,
      },
      {
        name: "env present",
        prepare: async () => writeSource({ mcpServers: { demo: { type: "http", url: "http://127.0.0.1:43123/mcp", headers: { Authorization: SECRET }, env: { A: "1" } } } }),
        message: /must not include env/,
      },
      {
        name: "missing bearer",
        prepare: async () => writeSource(makeSource({ auth: "Token nope" })),
        message: /Authorization header is invalid/,
      },
      {
        name: "oversized bearer",
        prepare: async () => writeSource(makeSource({ auth: "Bearer " + "a".repeat(9000) })),
        message: /too large/,
      },
    ]

    for (const c of cases) {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
      home = await mkdtemp(join(tmpdir(), "agp-mcp-add-local-"))
      vi.stubEnv("AGENTPROTO_HOME", home)
      file = join(home, "imported-mcps.json")
      output = []
      // Reset source path fully (previous case may have replaced it with a symlink).
      await rm(join(cwd, "real.json"), { force: true })
      await rm(sourcePath, { force: true })
      await writeSource(makeSource())
      await c.prepare()
      // Defensive: if a case left sourcePath as a symlink but intended content overwrite, keep as-is.
      const err = await run(["demo", "--from", sourcePath]).then(() => "", (e: Error) => e.message)
      expect(err, c.name).toMatch(c.message)
      expect(err).not.toContain(SECRET)
      expect(await exists(join(home, "mcp-credentials")), c.name).toBe(false)
      expect(await exists(file), c.name).toBe(false)
    }
  })

  it("refuses alias or credential conflicts without overwriting", async () => {
    await run(["demo", "--from", sourcePath])
    const second = await run(["demo", "--from", sourcePath]).then(() => "", (e: Error) => e.message)
    expect(second).toMatch(/already imported|already exists/)

    // Credential exists but import missing (interrupted case): refuse and keep file.
    const config = await loadImportedMcps(file)
    await saveImportedMcps({ ...config, imports: [] }, file)
    const credPath = join(home, "mcp-credentials", "demo.json")
    const before = await readFile(credPath, "utf8")
    const err = await run(["demo", "--from", sourcePath]).then(() => "", (e: Error) => e.message)
    expect(err).toMatch(/credential file already exists; remove it before retrying/)
    expect(await readFile(credPath, "utf8")).toBe(before)
  })

  it("refuses non-safe credential dir", async () => {
    const dir = join(home, "mcp-credentials")
    await mkdir(dir, { recursive: true, mode: 0o755 })
    await chmod(dir, 0o755)
    const err = await run(["demo", "--from", sourcePath]).then(() => "", (e: Error) => e.message)
    expect(err).toMatch(/credential directory is not safe/)
    expect(await exists(file)).toBe(false)
  })

  it("removes credential when import save fails", async () => {
    const d = deps()
    d.save = async () => {
      throw new Error("disk full")
    }
    const parsed = parseAddLocalArgs(["demo", "--from", sourcePath])
    if ("error" in parsed) throw new Error(parsed.error)
    await expect(mcpAddLocal(parsed, d)).rejects.toThrow("disk full")
    expect(await exists(join(home, "mcp-credentials", "demo.json"))).toBe(false)
    expect(await exists(file)).toBe(false)
  })

  it("allows only one concurrent winner", async () => {
    const parsedA = parseAddLocalArgs(["demo", "--from", sourcePath])
    const parsedB = parseAddLocalArgs(["demo", "--from", sourcePath])
    if ("error" in parsedA || "error" in parsedB) throw new Error("parse")

    const [a, b] = await Promise.allSettled([mcpAddLocal(parsedA, deps()), mcpAddLocal(parsedB, deps())])
    const ok = [a, b].filter(r => r.status === "fulfilled")
    const bad = [a, b].filter(r => r.status === "rejected") as PromiseRejectedResult[]
    expect(ok).toHaveLength(1)
    expect(bad).toHaveLength(1)
    expect(String(bad[0]!.reason?.message ?? bad[0]!.reason)).toMatch(/already imported|already exists|could not be/)

    const imports = await loadImportedMcps(file)
    expect(imports.imports).toHaveLength(1)
    const cred = join(home, "mcp-credentials", "demo.json")
    expect(await exists(cred)).toBe(true)
  })
})
