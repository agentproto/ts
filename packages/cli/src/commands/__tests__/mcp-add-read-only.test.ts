/** `mcp add --read-only`: the allow-list is written with the import, from what the server declared at that moment. */
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadImportedMcps, saveImportedMcps, withImportsLock } from "@agentproto/runtime/mcp-imports"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cliPersonFacts, mcpAdd, parseAddArgs, personPresent, type McpAddDeps, type PersonFacts, type ServerProbe } from "../mcp-add.js"

let dir: string
let file: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "agp-mcp-ro-")); file = join(dir, "imported-mcps.json") })
afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) })

const run = (probe: ServerProbe | Error, argv = ["demo", "--url", "https://tool.example/mcp", "--read-only"], confirm: McpAddDeps["confirm"] = async () => true, interactive = true, touched: string[] = [], env: Record<string, string> = {}, cwd = dir, facts: PersonFacts = {}) => {
  const args = parseAddArgs(argv)
  if ("error" in args) throw new Error(args.error)
  const deps: McpAddDeps = {
    load: () => loadImportedMcps(file), save: c => saveImportedMcps(c, file), lock: fn => withImportsLock(fn, file),
    secrets: { store: async () => {}, resolve: async () => undefined, remove: async () => {} },
    print: () => {}, env, cwd, file, connect: async () => { touched.push("connect"); if (probe instanceof Error) throw probe; return probe },
    interactive, confirm, ...facts,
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

  for (const flags of [[], ["--yes"], ["--read-only"], ["--read-only", "--yes"]]) {
    it(`refuses [${flags.join(" ")}] without an interactive terminal, before the server is touched`, async () => {
      let asked = false
      const touched: string[] = []
      const err = await run(readOnlyProbe, [...url, ...flags], async () => { asked = true; return true }, false, touched).catch((e: Error) => e)
      expect((err as Error).message).toMatch(/nothing was saved/)
      expect((err as Error).message).toContain(
        `\n  agentproto mcp add demo --url https://tool.example/mcp${flags.includes("--read-only") ? " --read-only" : ""}`,
      )
      expect((err as Error).message.split("\n")).toHaveLength(2)
      expect((err as Error).message).not.toContain("--yes")
      expect(asked).toBe(false)
      expect(touched).toEqual([])
      await expect(access(file)).rejects.toThrow()
    })
  }

  for (const [who, facts] of [["a process started by the daemon", { startedByDaemon: true }], ["a process inside a daemon session", { insideDaemonSession: true }]] as const) {
    it(`refuses ${who}, even on a terminal, and saves and launches nothing`, async () => {
      const touched: string[] = []
      const err = await run(readOnlyProbe, [...url, "--yes"], undefined, true, touched, {}, dir, facts).catch((e: Error) => e)
      expect((err as Error).message).toMatch(/nothing was saved/)
      expect((err as Error).message).toContain("\n  agentproto mcp add demo --url https://tool.example/mcp")
      expect(touched).toEqual([])
      await expect(access(file)).rejects.toThrow()
    })
  }

  it("reads the daemon facts of this process from its environment", () => {
    vi.stubEnv("AGENTPROTO_SESSION_ID", "")
    vi.stubEnv("AGENTPROTO_DAEMON_PID", "")
    expect(cliPersonFacts()).toMatchObject({ insideDaemonSession: false, startedByDaemon: false })
    vi.stubEnv("AGENTPROTO_SESSION_ID", "sess_1")
    vi.stubEnv("AGENTPROTO_DAEMON_PID", String(process.pid + 1))
    expect(cliPersonFacts()).toMatchObject({ insideDaemonSession: true, startedByDaemon: true })
    expect(personPresent({ ...cliPersonFacts(), interactive: true })).toBe(false)
  })

  it("does not start a stdio command without an interactive terminal", async () => {
    const marker = join(dir, "started")
    const args = parseAddArgs(["demo", "--", process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`])
    if ("error" in args) throw new Error(args.error)
    const lines: string[] = []
    await expect(mcpAdd(args, {
      load: () => loadImportedMcps(file), save: c => saveImportedMcps(c, file), lock: fn => withImportsLock(fn, file),
      secrets: { store: async () => {}, resolve: async () => undefined, remove: async () => {} },
      print: l => void lines.push(l), env: {}, cwd: dir, file, interactive: false,
    })).rejects.toThrow(/nothing was saved/)
    await expect(access(marker)).rejects.toThrow()
    expect(lines).toEqual([])
  })

  const refusal = async (argv: string[], env: Record<string, string> = {}, cwd?: string): Promise<string> => {
    const err = await run(readOnlyProbe, argv, undefined, false, [], env, cwd).catch((e: Error) => e)
    return (err as Error).message
  }

  it("does not print a header or env value in the command to run by hand", async () => {
    const http = await refusal([...url, "--read-only", "--sse", "--header", "X-Key: plainvalue1", "--header", "Authorization: Bearer ${TOKEN}"])
    expect(http).toContain("--sse --read-only --header 'X-Key: <value>' --header 'Authorization: Bearer ${TOKEN}'")
    expect(http).not.toContain("plainvalue1")
    const stdio = await refusal(["demo", "--env", "DEMO_KEY=plainvalue2", "--", "server", "a b", ">out"])
    expect(stdio).toContain("agentproto mcp add demo --env DEMO_KEY -- server 'a b' '>out'")
    expect(stdio).not.toContain("plainvalue2")
  })

  it("hides an --env value repeated in the server arguments", async () => {
    for (const [flag, env] of [["API_KEY=plainvalue3", {}], ["API_KEY", { API_KEY: "plainvalue3" }]] as const) {
      const message = await refusal(["demo", "--env", flag, "--", "server", "--key", "plainvalue3", "--x=a-plainvalue3-b"], env)
      expect(message).toContain("--env API_KEY -- server --key '<hidden>' '--x=a-<hidden>-b'")
      expect(message).not.toContain("plainvalue3")
    }
  })

  it("hides a secret in the working directory or in a path", async () => {
    await writeFile(join(dir, "server.mjs"), "")
    for (const [part, env] of [["plainvalue4", { API_TOKEN: "plainvalue4" }], ["sk-test-0123456789abcdef", {}]] as const) {
      const cwd = join(dir, part)
      await mkdir(cwd)
      await writeFile(join(cwd, "server.mjs"), "")
      const stdio = await refusal(["demo", "--", "node", "server.mjs"], env, cwd)
      expect(stdio).toMatch(/\n  cd '.*<hidden>' && agentproto mcp add demo -- node server\.mjs$/)
      expect(stdio).not.toContain(part)
      const http = await refusal(["demo", "--url", `https://tool.example/${part}/mcp`], env)
      expect(http).toContain("<hidden>")
      expect(http).not.toContain(part)
    }
  })

  it("names the working directory when a relative argument needs it", async () => {
    await writeFile(join(dir, "server.mjs"), "")
    expect(await refusal(["demo", "--", "node", "server.mjs"])).toContain(`\n  cd ${dir} && agentproto mcp add demo -- node server.mjs`)
  })

  it("leaves the URL fragment out of the command and says so", async () => {
    const message = await refusal(["demo", "--url", "https://tool.example/mcp#plainvalue5"])
    expect(message).toMatch(/fragment/)
    expect(message).toContain("\n  agentproto mcp add demo --url https://tool.example/mcp")
    expect(message).not.toContain("plainvalue5")
  })

  it("hides what is glued to a short option, and secrets given plainly", async () => {
    const message = await refusal(["demo", "--", "server", "-ksk-test-0123456789abcdef", "-kplainvalue6", "-y", "--token", "plainvalue7"])
    expect(message).toContain("-- server '-k<hidden>' '-k<hidden>' -y --token '<hidden>'")
    expect(message).not.toMatch(/sk-test|plainvalue/)
    const http = await refusal(["demo", "--url", "https://u:plainvalue8@tool.example/mcp?token=plainvalue9"])
    expect(http).not.toMatch(/plainvalue/)
  })

  it("adds without --read-only and without a question in an interactive terminal", async () => {
    let asked = false
    await run(readOnlyProbe, url, async () => { asked = true; return false })
    expect(asked).toBe(false)
    expect((await loadImportedMcps(file)).imports).toHaveLength(1)
  })
})
