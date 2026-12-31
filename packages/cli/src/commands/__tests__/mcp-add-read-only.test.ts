/** `mcp add --read-only`: the allow-list is written with the import, from what the server declared at that moment. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadImportedMcps, saveImportedMcps, withImportsLock } from "@agentproto/runtime/mcp-imports"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mcpAdd, parseAddArgs, type McpAddDeps, type ServerProbe } from "../mcp-add.js"

let dir: string
let file: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "agp-mcp-ro-")); file = join(dir, "imported-mcps.json") })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const run = (probe: ServerProbe, argv = ["demo", "--url", "https://tool.example/mcp", "--read-only"]) => {
  const args = parseAddArgs(argv)
  if ("error" in args) throw new Error(args.error)
  const deps: McpAddDeps = {
    load: () => loadImportedMcps(file), save: c => saveImportedMcps(c, file), lock: fn => withImportsLock(fn, file),
    secrets: { store: async () => {}, resolve: async () => undefined, remove: async () => {} },
    print: () => {}, env: {}, cwd: dir, file, connect: async () => probe,
  }
  return mcpAdd(args, deps)
}

describe("mcp add --read-only", () => {
  it("parses the flag", () => {
    expect(parseAddArgs(["a", "--url", "https://x.example/", "--read-only"])).toMatchObject({ readOnly: true })
    expect(parseAddArgs(["a", "--url", "https://x.example/"])).toMatchObject({ readOnly: false })
  })

  it("saves allowTools with exactly the read-only names", async () => {
    await run({ tools: ["search", "delete", "fetch"], readOnlyTools: ["search", "fetch"] })
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toEqual(["search", "fetch"])
  })

  it("saves an empty list, which blocks everything, when none is declared read-only", async () => {
    await run({ tools: ["delete"], readOnlyTools: [] })
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toEqual([])
  })

  it("refuses an action named `*`, and saves nothing", async () => {
    await expect(run({ tools: ["*", "search"], readOnlyTools: ["*"] })).rejects.toThrow(/pattern character/)
    expect((await loadImportedMcps(file)).imports).toEqual([])
  })

  it("leaves allowTools unset without the flag", async () => {
    await run({ tools: ["search"], readOnlyTools: ["search"] }, ["demo", "--url", "https://tool.example/mcp"])
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toBeUndefined()
  })
})
