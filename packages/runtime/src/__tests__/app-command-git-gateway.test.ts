/** git, run by the real daemon for an app's session under the real OS sandbox: the user's git settings are closed to it, and git still runs. Made-up home. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"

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

describe.skipIf(!canRunSandbox)("git through command_execute", () => {
  let base = "", app = "", plain = ""
  let gateway: GatewayHandle
  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "app-git-")))
    const home = join(base, "home"), workspace = join(home, "ws")
    const appDir = join(base, "apps", "one"), dataDir = join(base, "app-data", "one")
    for (const d of [join(workspace, ".agentproto"), appDir, dataDir]) mkdirSync(d, { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["git"] }))
    vi.stubEnv("HOME", home)
    vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
    for (const name of ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"]) vi.stubEnv(name, undefined)
    const { createGateway } = await import("../index.js")
    gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(base, "sessions.json"), resolveAgentAdapter: async () => null })
    const agentSession = () => ({ sessionId: "acp", async *send() { return }, async cancel() {}, async close() {} }) as never
    const boundary = buildAppBoundary({ app: { appId: "@acme/one", dir: appDir, dataDir }, daemonWorkspace: workspace })
    app = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: appDir, agentSession: agentSession(), adapterSlug: "mock", meta: boundaryMeta(boundary) }).id
    plain = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock" }).id
  }, 60_000)
  afterAll(async () => { await gateway?.stop(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }) })

  async function gitConfig(sessionId: string): Promise<string> {
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?callerSessionId=${sessionId}`)))
    try {
      const r = (await client.callTool({ name: "command_execute", arguments: { command: "git", args: ["config", "--list"] } })) as { content: Array<{ text: string }> }
      return r.content.map(c => c.text).join("\n")
    } finally { await client.close() }
  }

  it("runs for an app without the user's settings, which the user's own session keeps", async () => {
    // The home the test setup made for this test.
    writeFileSync(join(process.env.HOME!, ".gitconfig"), "[user]\n\tname = Witness\n")
    const ofApp = await gitConfig(app)
    expect(ofApp).toMatch(/"exitCode":\s*0\b/)
    expect(ofApp).not.toContain("Witness")
    expect(await gitConfig(plain)).toContain("Witness")
  })
})
