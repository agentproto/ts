/** `mcp add --read-only`: the allow-list is written with the import, from what the server declared at that moment. */
import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadImportedMcps, saveImportedMcps, withImportsLock } from "@agentproto/runtime/mcp-imports"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mcpAdd, parseAddArgs, type McpAddDeps, type ServerProbe } from "../mcp-add.js"

let dir: string
let file: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "agp-mcp-ro-")); file = join(dir, "imported-mcps.json") })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const run = (probe: ServerProbe | Error, argv = ["demo", "--url", "https://tool.example/mcp", "--read-only"], confirm: McpAddDeps["confirm"] = async () => true, interactive = true) => {
  const args = parseAddArgs(argv)
  if ("error" in args) throw new Error(args.error)
  const deps: McpAddDeps = {
    load: () => loadImportedMcps(file), save: c => saveImportedMcps(c, file), lock: fn => withImportsLock(fn, file),
    secrets: { store: async () => {}, resolve: async () => undefined, remove: async () => {} },
    print: () => {}, env: {}, cwd: dir, file, connect: async () => { if (probe instanceof Error) throw probe; return probe },
    interactive, confirm,
  }
  return mcpAdd(args, deps)
}

describe("mcp add --read-only", () => {
  it("parses the flag", () => {
    expect(parseAddArgs(["a", "--url", "https://x.example/", "--read-only"])).toMatchObject({ readOnly: true })
    expect(parseAddArgs(["a", "--url", "https://x.example/"])).toMatchObject({ readOnly: false })
  })

  it("saves allowTools with exactly the read-only names", async () => {
    await run({ tools: [{ name: "search", readOnlyHint: true }, { name: "delete" }, { name: "fetch", readOnlyHint: true }] })
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toEqual(["search", "fetch"])
  })

  it("saves an empty list, which blocks everything, when none is declared read-only", async () => {
    await run({ tools: [{ name: "delete" }] })
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toEqual([])
  })

  it("refuses an action named `*`, and saves nothing", async () => {
    await expect(run({ tools: [{ name: "*", readOnlyHint: true }, { name: "search" }] })).rejects.toThrow(/pattern character/)
    expect((await loadImportedMcps(file)).imports).toEqual([])
  })

  it("leaves allowTools unset without the flag", async () => {
    await run({ tools: [{ name: "search", readOnlyHint: true }] }, ["demo", "--url", "https://tool.example/mcp"])
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toBeUndefined()
  })

  it("does not suggest a login that would drop read-only for a server that needs an account", async () => {
    const err = await run(new Error("401 Unauthorized")).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/cannot be added read-only yet/)
    expect((err as Error).message).not.toMatch(/mcp login/)
    expect((await loadImportedMcps(file)).imports).toEqual([])
  })

  it("still suggests the login for a plain add", async () => {
    const err = await run(new Error("401 Unauthorized"), ["demo", "--url", "https://tool.example/mcp"]).catch((e: Error) => e)
    expect((err as Error).message).toMatch(/mcp login demo --url/)
  })

  it("shows the kept actions and saves nothing when the person declines", async () => {
    let shown: string[] = []
    await expect(run({ tools: [{ name: "a", readOnlyHint: true }, { name: "b" }] }, undefined, async allowed => { shown = allowed; return false })).rejects.toThrow(/not confirmed/)
    expect(shown).toEqual(["a"])
    expect((await loadImportedMcps(file)).imports).toEqual([])
  })

  it("saves when confirmed, and does not ask with --yes", async () => {
    await run({ tools: [{ name: "a", readOnlyHint: true }] }, undefined, async () => true)
    expect((await loadImportedMcps(file)).imports[0]!.allowTools).toEqual(["a"])
    let asked = false
    await run({ tools: [{ name: "a", readOnlyHint: true }] }, ["other", "--url", "https://tool.example/mcp", "--read-only", "--yes"], async () => { asked = true; return false })
    expect(asked).toBe(false)
  })

  const readOnlyProbe: ServerProbe = { tools: [{ name: "a", readOnlyHint: true }, { name: "b" }] }
  const url = ["demo", "--url", "https://tool.example/mcp"]

  for (const extra of [[], ["--yes"]]) {
    it(`refuses without an interactive terminal${extra.length ? ", --yes included" : ""}, and saves nothing`, async () => {
      let asked = false
      const err = await run(readOnlyProbe, [...url, "--read-only", ...extra], async () => { asked = true; return true }, false).catch((e: Error) => e)
      expect((err as Error).message).toMatch(/nothing was saved/)
      expect((err as Error).message).toContain("\n  agentproto mcp add demo --url https://tool.example/mcp --read-only")
      expect((err as Error).message).not.toContain("--read-only --yes")
      expect(asked).toBe(false)
      await expect(access(file)).rejects.toThrow()
    })
  }

  it("does not print a header or env value in the command to run by hand", async () => {
    const http = await run(readOnlyProbe, [...url, "--read-only", "--sse", "--header", "X-Key: plainvalue1", "--header", "Authorization: Bearer ${TOKEN}"], undefined, false).catch((e: Error) => e)
    expect((http as Error).message).toContain("--sse --read-only --header 'X-Key: <value>' --header 'Authorization: Bearer ${TOKEN}'")
    expect((http as Error).message).not.toContain("plainvalue1")
    const stdio = await run(readOnlyProbe, ["demo", "--read-only", "--env", "DEMO_KEY=plainvalue2", "--", "server", "a b", ">out"], undefined, false).catch((e: Error) => e)
    expect((stdio as Error).message).toContain("agentproto mcp add demo --read-only --env DEMO_KEY -- server 'a b' '>out'")
    expect((stdio as Error).message).not.toContain("plainvalue2")
    await expect(access(file)).rejects.toThrow()
  })

  it("adds without --read-only and without a question when there is no interactive terminal", async () => {
    let asked = false
    await run(readOnlyProbe, url, async () => { asked = true; return false }, false)
    expect(asked).toBe(false)
    expect((await loadImportedMcps(file)).imports).toHaveLength(1)
  })
})
