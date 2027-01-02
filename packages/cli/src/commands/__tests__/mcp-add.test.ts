/**
 * `agentproto mcp add|list|remove`, against a real stdio MCP server (a
 * dependency-free fixture), a temp imports file and an in-memory keychain.
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadImportedMcps, saveImportedMcps, withImportsLock } from "@agentproto/runtime/mcp-imports"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mcpAdd, mcpList, mcpRemove, packageSpec, parseAddArgs, type McpAddDeps } from "../mcp-add.js"

const SERVER = `
import { createInterface } from "node:readline"
if (process.env.FIXTURE_FAIL) {
  process.stderr.write("boom: bad key " + process.env.API_KEY + "\\n")
  process.exit(3)
}
const send = m => process.stdout.write(JSON.stringify(m) + "\\n")
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize")
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.2.3" } } })
  else if (method === "tools/list" && process.env.FIXTURE_DUPLICATE_TOOLS)
    send({ jsonrpc: "2.0", id, result: { tools: [
      { name: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "echo", inputSchema: { type: "object" } },
      { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    ] } })
  else if (method === "tools/list")
    send({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }, { name: "env_" + (process.env.API_KEY ? "set" : "unset"), inputSchema: { type: "object" } }] } })
  else if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "no" } })
})
`

const SECRET = "sk-test-0123456789abcdef"

let dir: string
let file: string
let server: string
let keychain: Map<string, string>
let output: string[]

const deps = (env: Record<string, string> = {}): McpAddDeps => ({
  load: () => loadImportedMcps(file),
  save: c => saveImportedMcps(c, file),
  lock: fn => withImportsLock(fn, file),
  secrets: {
    store: async (ref, v) => void keychain.set(ref, v),
    resolve: async ref => keychain.get(ref),
    remove: async ref => void keychain.delete(ref),
  },
  print: line => void output.push(line),
  env,
  cwd: dir,
  file,
  // A person at a terminal who agrees: a read-only add is refused without one.
  interactive: true,
  confirm: async () => true,
})

const add = (argv: string[], env?: Record<string, string>) => {
  const args = parseAddArgs(argv)
  if ("error" in args) throw new Error(args.error)
  return mcpAdd(args, deps(env))
}

const exists = (p: string) => stat(p).then(() => true, () => false)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agp-mcp-add-"))
  file = join(dir, "imported-mcps.json")
  server = join(dir, "server.mjs")
  await writeFile(server, SERVER)
  keychain = new Map()
  output = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("mcp add", () => {
  it("excludes duplicate tool names with conflicting read-only hints", async () => {
    const r = await add([
      "demo", "--read-only", "--env", "FIXTURE_DUPLICATE_TOOLS=1", "--", process.execPath, server,
    ])
    expect(r.tools).toEqual(["echo", "echo", "search"])
    const saved = await loadImportedMcps(file)
    expect(saved.imports[0]?.allowTools).toEqual(["search"])
  })

  it("starts the server, lists its tools and saves only the import", async () => {
    const r = await add(["demo", "--", process.execPath, server])
    expect(r.tools).toEqual(["echo", "env_unset"])
    const saved = await loadImportedMcps(file)
    expect(saved.imports).toHaveLength(1)
    expect(saved.imports[0]).toMatchObject({
      id: "manual:cli:demo",
      alias: "demo",
      resolve: "snapshot",
      snapshot: { type: "stdio", command: process.execPath, args: [server] },
    })
    expect(await exists(join(dir, "workspaces.json"))).toBe(false)
    expect(await exists(join(dir, ".mcp.json"))).toBe(false)
    const text = output.join("\n")
    expect(text).toContain(server)
    expect(text).toContain("fixture 1.2.3")
    expect(text).toContain("echo")
  })

  it("shows the exact command before anything is started or written", async () => {
    await add(["demo", "--", process.execPath, server])
    const shown = output.findIndex(l => l.includes(server))
    const saved = output.findIndex(l => l.startsWith("Saved"))
    expect(shown).toBeGreaterThanOrEqual(0)
    expect(shown).toBeLessThan(saved)
  })

  it("puts env values in the keychain, never in the file or the output, and says where", async () => {
    const r = await add(["demo", "--env", "API_KEY", "--", process.execPath, server], { API_KEY: SECRET })
    expect(r.tools).toContain("env_set")
    const ref = "agentproto/mcp-import/manual:cli:demo#env:API_KEY"
    expect(keychain.get(ref)).toBe(SECRET)
    expect(await readFile(file, "utf8")).not.toContain(SECRET)
    expect(output.join("\n")).not.toContain(SECRET)
    expect(output.join("\n")).toContain(ref)
  })

  it("saves nothing when the server does not start, and redacts its stderr", async () => {
    const run = add(["demo", "--env", `API_KEY=${SECRET}`, "--env", "FIXTURE_FAIL=1", "--", process.execPath, server])
    const error = await run.then(() => "", (e: Error) => e.message)
    expect(error).toMatch(/did not start/)
    expect(error).toContain("boom: bad key <hidden>")
    expect(error).not.toContain(SECRET)
    expect(output.join("\n")).not.toContain(SECRET)
    expect(await exists(file)).toBe(false)
    expect(keychain.size).toBe(0)
  })

  it("names a command that does not exist, and saves nothing", async () => {
    await expect(add(["demo", "--", "no-such-binary-agp"])).rejects.toThrow(/did not start.*no-such-binary-agp/s)
    expect(await exists(file)).toBe(false)
  })

  it("saves nothing and leaves no keychain entry when a secret cannot be stored", async () => {
    const args = parseAddArgs(["demo", "--env", "A=first-value", "--env", "B=second-value", "--", process.execPath, server])
    if ("error" in args) throw new Error(args.error)
    const d = deps()
    d.secrets.store = async (ref, v) => {
      if (ref.endsWith("env:B")) throw new Error("keychain locked")
      keychain.set(ref, v)
    }
    await expect(mcpAdd(args, d)).rejects.toThrow(/nothing was saved/i)
    expect(keychain.size).toBe(0)
    expect(await exists(file)).toBe(false)
  })

  it("leaves no keychain entry when the file cannot be written", async () => {
    const d = deps()
    d.save = async () => {
      throw new Error("disk full")
    }
    const args = parseAddArgs(["demo", "--env", `API_KEY=${SECRET}`, "--", process.execPath, server])
    if ("error" in args) throw new Error(args.error)
    await expect(mcpAdd(args, d)).rejects.toThrow("disk full")
    expect(keychain.size).toBe(0)
  })

  it("refuses a name that is already imported", async () => {
    await add(["demo", "--", process.execPath, server])
    await expect(add(["demo", "--", process.execPath, server])).rejects.toThrow(/already imported.*mcp remove demo/s)
  })

  it.each([
    [["--", "srv", "--api-key", SECRET]],
    [["--", "srv", `--token=${SECRET}`]],
    [["--", "srv", SECRET]],
    [["--", "srv", "postgres://bob:hunter22@db.local/x"]],
    [["--url", `https://example.com/mcp?access_token=${SECRET}`]],
    [["--url", "https://bob:hunter22@example.com/mcp"]],
  ])("refuses a secret where it would be stored in clear, without echoing it (%j)", async tail => {
    const error = await add(["demo", ...tail]).then(() => "", (e: Error) => e.message)
    expect(error).toMatch(/--env|--header/)
    expect(error).not.toContain(SECRET)
    expect(error).not.toContain("hunter22")
    expect(output.join("\n")).not.toContain(SECRET)
    expect(await exists(file)).toBe(false)
  })

  it("keeps a url's header in the keychain, and connects with its value", async () => {
    const args = parseAddArgs(["r", "--url", "https://mcp.example.com/mcp", "--header", `Authorization: Bearer ${SECRET}`])
    if ("error" in args) throw new Error(args.error)
    let connectedWith = ""
    await mcpAdd(args, {
      ...deps(),
      connect: async e => {
        connectedWith = e.snapshot.headers!.Authorization!
        return { tools: [{ name: "t" }] }
      },
    })
    expect(connectedWith).toBe(`Bearer ${SECRET}`)
    expect(keychain.get("agentproto/mcp-import/manual:cli:r#header:Authorization")).toBe(`Bearer ${SECRET}`)
    expect(await readFile(file, "utf8")).not.toContain(SECRET)
    expect(output.join("\n")).not.toContain(SECRET)
  })

  it("saves nothing when a url does not answer", async () => {
    await expect(add(["r", "--url", "http://127.0.0.1:1/mcp"])).rejects.toThrow(/did not start, nothing was saved/)
    expect(await exists(file)).toBe(false)
  })

  it("refuses a ${VAR} in a url: nothing would ever expand it", async () => {
    await expect(add(["r", "--url", "https://example.com/mcp?token=${TOKEN}"])).rejects.toThrow(/not expanded.*--header/s)
    expect(await exists(file)).toBe(false)
  })

  it("says the command itself holds a secret, without pointing at an argument", async () => {
    const error = await add(["demo", "--", "postgres://bob:hunter22@db.local/x"]).then(() => "", (e: Error) => e.message)
    expect(error).toMatch(/the command itself/)
    expect(error).not.toContain("argument 0")
    expect(error).not.toContain("hunter22")
  })

  it("gives up on a server that never answers, and saves nothing", async () => {
    const args = parseAddArgs(["demo", "--", "srv"])
    if ("error" in args) throw new Error(args.error)
    await expect(mcpAdd(args, { ...deps(), connect: () => new Promise(() => {}), timeoutMs: 50 })).rejects.toThrow(
      /did not start, nothing was saved: no answer within/,
    )
    expect(await exists(file)).toBe(false)
  })

  it("warns about an npx package with no fixed version", async () => {
    const args = parseAddArgs(["demo", "--", "npx", "-y", "some-mcp-server"])
    if ("error" in args) throw new Error(args.error)
    // Stubbed start: no registry access from a test.
    await mcpAdd(args, { ...deps(), connect: async () => ({ tools: [] }) })
    expect(output.join("\n")).toMatch(/warning:.*some-mcp-server.*no fixed version/i)
  })
})

describe("packageSpec", () => {
  it.each([
    ["npx", ["-y", "pkg@1.2.3"], "pkg@1.2.3", true],
    ["/usr/local/bin/npx", ["-y", "@scope/pkg@1.0.0", "--port", "3"], "@scope/pkg@1.0.0", true],
    ["npx", ["-y", "@scope/pkg"], "@scope/pkg", false],
    ["npx", ["pkg@latest"], "pkg@latest", false],
    ["npx", ["pkg@^1.2.0"], "pkg@^1.2.0", false],
    ["npx", ["--package", "pkg@2", "bin"], "pkg@2", false],
    ["pnpm", ["dlx", "pkg"], "pkg", false],
    ["bunx", ["pkg@3.0.0-rc.1"], "pkg@3.0.0-rc.1", true],
  ])("%s %j", (command, args, spec, pinned) => {
    expect(packageSpec(command, args)).toEqual({ spec, pinned })
  })

  it("is undefined for a plain program", () => {
    expect(packageSpec("node", ["server.js"])).toBeUndefined()
  })
})

describe("parseAddArgs", () => {
  it("takes headers for a url", () => {
    expect(parseAddArgs(["r", "--url", "https://example.com/mcp", "--header", "Authorization: Bearer x"])).toMatchObject({
      name: "r",
      url: "https://example.com/mcp",
      headers: [["Authorization", "Bearer x"]],
    })
  })

  it.each([
    [[]],
    [["demo"]],
    [["demo", "--url", "https://x.example", "--", "srv"]],
    [["demo", "--url", "file:///etc/passwd"]],
    [["demo", "--header", "A: b", "--", "srv"]],
  ])("rejects %j", argv => {
    expect(parseAddArgs(argv)).toHaveProperty("error")
  })

  it("never echoes a value in a usage error", () => {
    for (const argv of [["demo", `--tokn=${SECRET}`], ["demo", SECRET], ["demo", "--header", SECRET, "--url", "https://x.example"]]) {
      const r = parseAddArgs(argv)
      expect("error" in r && r.error).toBeTruthy()
      expect(JSON.stringify(r)).not.toContain(SECRET)
    }
  })
})

describe("mcp list / remove", () => {
  it("lists without any secret, then removes the import and its secrets", async () => {
    await add(["demo", "--env", `API_KEY=${SECRET}`, "--", process.execPath, server])
    output = []
    await mcpList(deps())
    expect(output.join("\n")).toContain("demo")
    expect(output.join("\n")).toContain("API_KEY")
    expect(output.join("\n")).not.toContain(SECRET)

    await mcpRemove("demo", { force: false }, { ...deps(), sessionsUsing: async () => [] })
    expect((await loadImportedMcps(file)).imports).toEqual([])
    expect(keychain.size).toBe(0)
  })

  it("hides only the secret of a command imported another way", async () => {
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        imports: [{ id: "x", alias: "x", addedAt: "", snapshot: { id: "x", source: "workspace", scope: "manual", name: "x", type: "stdio", command: "srv", args: ["--token", SECRET, "--port", "3"] } }],
      }),
    )
    await mcpList(deps())
    expect(output.join("\n")).toContain("command: srv --token <hidden> --port 3")
  })

  it("does not hold the imports lock while it asks the daemon", async () => {
    await add(["demo", "--", process.execPath, server])
    await mcpRemove("demo", { force: false }, {
      ...deps(),
      // Would wait for the lock and fail if `remove` still held it.
      sessionsUsing: async () => {
        await withImportsLock(async () => {}, file)
        return []
      },
    })
    expect((await loadImportedMcps(file)).imports).toEqual([])
  }, 15_000)

  it("refuses to remove an import a running session mounts, unless forced", async () => {
    await add(["demo", "--", process.execPath, server])
    const d = { ...deps(), sessionsUsing: async () => ["sess_1"] }
    await expect(mcpRemove("demo", { force: false }, d)).rejects.toThrow(/sess_1.*--force/s)
    await mcpRemove("demo", { force: true }, d)
    expect((await loadImportedMcps(file)).imports).toEqual([])
  })

  it("says so for an unknown name", async () => {
    await expect(mcpRemove("nope", { force: false }, { ...deps(), sessionsUsing: async () => [] })).rejects.toThrow(/no imported MCP/i)
  })

  it("removes a managed local host-file credential created by add-local shape", async () => {
    await add(["demo", "--", process.execPath, server])
    const credDir = join(dir, "mcp-credentials")
    await mkdir(credDir, { recursive: true })
    const credPath = join(credDir, "demo.json")
    await writeFile(credPath, JSON.stringify({ url: "http://127.0.0.1:43123/mcp", value: "Bearer test-local-secret", managedBy: "mcp-add-local" }))
    // Rewrite import to look like an add-local entry.
    const config = await loadImportedMcps(file)
    const base = config.imports[0]!
    config.imports[0] = {
      ...base,
      snapshot: { ...base.snapshot, type: "http", url: "http://127.0.0.1:43123/mcp", command: undefined, args: undefined },
      resolve: "snapshot",
      subsession: "aip-59",
      secretRefs: { headers: { Authorization: "host-file:demo" } },
    }
    await saveImportedMcps(config, file)

    await mcpRemove("demo", { force: false }, { ...deps(), home: dir, sessionsUsing: async () => [] })
    expect(await exists(credPath)).toBe(false)
    expect(output.join("\n")).toContain("removed local credential file")
  })

  it("does not delete an unmanaged/operator-provisioned host-file credential", async () => {
    await add(["demo", "--", process.execPath, server])
    const credDir = join(dir, "mcp-credentials")
    await mkdir(credDir, { recursive: true })
    const credPath = join(credDir, "demo.json")
    await writeFile(credPath, JSON.stringify({ url: "http://127.0.0.1:43123/mcp", value: "Bearer operator-secret" }))
    const config = await loadImportedMcps(file)
    const base = config.imports[0]!
    config.imports[0] = {
      ...base,
      snapshot: { ...base.snapshot, type: "http", url: "http://127.0.0.1:43123/mcp", command: undefined, args: undefined },
      resolve: "snapshot",
      subsession: "aip-59",
      secretRefs: { headers: { Authorization: "host-file:demo" } },
    }
    await saveImportedMcps(config, file)

    await mcpRemove("demo", { force: false }, { ...deps(), home: dir, sessionsUsing: async () => [] })
    expect(await exists(credPath)).toBe(true)
    expect(output.join("\n")).not.toContain("removed local credential file")
  })
})
