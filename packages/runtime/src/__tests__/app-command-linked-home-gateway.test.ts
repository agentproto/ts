/** What an app's session reads through `command_execute`, and what an agent it starts reads with its own tools, under the real OS sandbox, when the daemon's directory is a link that leaves the user's home. Made-up home. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { resolveCommandSandbox, type SandboxZones } from "@agentproto/command-sandbox"

import type { GatewayHandle } from "../index.js"
import { boundaryMeta, buildAppBoundary } from "../apps/boundary.js"

/** The backend exists AND runs here (not nested in another sandbox). */
const canRunSandbox = (() => {
  const argv = resolveCommandSandbox()?.wrap(["cat", "/dev/null"], { workspace: tmpdir(), extraReadPaths: [], network: "allow" })
  return argv !== undefined && spawnSync(argv[0]!, argv.slice(1)).status === 0
})()

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

describe.skipIf(!canRunSandbox)("a session of an app with the daemon's directory on another disk", () => {
  let disk = "", appDir = ""
  const starts: Array<{ fsZones: SandboxZones; configDir: string }> = []
  let base = "", secret = "", appFile = "", app = "", plain = ""
  let gateway: GatewayHandle
  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "linked-home-")))
    disk = join(base, "disk"); appDir = join(disk, "apps", "one")
    const home = join(base, "home"), workspace = join(home, "ws")
    // The app is installed inside the daemon's directory: hiding it must not hide the app.
    const dataDir = join(disk, "app-data", "one")
    for (const d of [join(workspace, ".agentproto"), appDir, dataDir]) mkdirSync(d, { recursive: true })
    symlinkSync(disk, join(home, ".agentproto"))
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["cat"] }))
    const program = join(disk, "npm", "bin", "tool")
    mkdirSync(join(disk, "npm", "bin"), { recursive: true }); writeFileSync(program, "#!/bin/sh\n# WITNESS\necho started\n"); chmodSync(program, 0o755)
    secret = join(disk, "witness.txt"); writeFileSync(secret, "WITNESS")
    appFile = join(appDir, "own.txt"); writeFileSync(appFile, "OWN-FILE")
    const agentSession = () => ({ sessionId: "acp", async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }) as never
    vi.stubEnv("HOME", home)
    vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
    const { createGateway } = await import("../index.js")
    gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(base, "sessions.json"), resolveAgentAdapter: async () => ({ supportsFsZones: true, commandPreview: "mock", startSession: async (o: never) => { starts.push(o); return agentSession() } }) as never })
    const boundary = buildAppBoundary({ app: { appId: "@acme/one", dir: appDir, dataDir }, daemonWorkspace: workspace })
    app = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: appDir, agentSession: agentSession(), adapterSlug: "mock", meta: boundaryMeta(boundary) }).id
    plain = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock" }).id
  }, 60_000)
  afterAll(async () => { await gateway?.stop(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }) })

  async function tool(name: string, args: Record<string, unknown>, sessionId: string): Promise<string> {
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?callerSessionId=${sessionId}`)))
    try {
      return ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map(c => c.text).join("\n")
    } finally { await client.close() }
  }
  const cat = (path: string, sessionId: string) => tool("command_execute", { command: "cat", args: [path] }, sessionId)

  it("does not read it for an app's session, which still reads its own files; the user's session is unchanged", async () => {
    expect(await cat(secret, app)).not.toContain("WITNESS")
    expect(await cat(appFile, app)).toContain("OWN-FILE")
    expect(await cat(secret, plain)).toContain("WITNESS")
  })

  it("is closed to the agent it starts, but for what that agent needs to start and its own directories", async () => {
    const answer = await tool("agent_start", { adapter: "mock", cwd: appDir }, app)
    expect(starts, answer).toHaveLength(1)
    const { fsZones, configDir } = starts[0]!
    const put = (rel: string): string => { const f = join(disk, rel); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "WITNESS"); return f }
    // `brand-new.json` stands for a file added later: nothing names it.
    const closed = ["config.json", "brand-new.json", "sessions/other.jsonl", "adapter-config/sess_other/settings.json", "npm/etc/npmrc", "command-guard/journal.jsonl"].map(put)
    const own = join(realpathSync(join(configDir, "..")), basename(configDir), "settings.json")
    mkdirSync(join(own, ".."), { recursive: true }); writeFileSync(own, "WITNESS")
    // The names the agent starts from were there before the launch, as in a real installation.
    const program = join(disk, "npm", "bin", "tool")
    const script = [...closed, own, program].map((f, i) => `grep -q WITNESS '${f}' 2>/dev/null && echo "read ${i}"`).join("; ")
    const [bin, ...args] = resolveCommandSandbox()!.wrap(["/bin/sh", "-c", `${script}; '${program}'; echo x > '${closed[0]!}'`], {
      workspace: appDir, extraReadPaths: [], extraWritePaths: [configDir, join(own, "..")], zones: fsZones, network: "allow",
    })
    const out = spawnSync(bin!, args, { encoding: "utf8" })
    expect(out.stdout.trim().split("\n"), out.stderr).toEqual([`read ${closed.length}`, `read ${closed.length + 1}`, "started"])
    expect(readFileSync(closed[0]!, "utf8")).toBe("WITNESS")
  })
})
