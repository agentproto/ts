/** A command an app's session asks the real daemon to run, under the real OS sandbox, when the daemon's directory is a link that leaves the user's home. Made-up home. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

describe.skipIf(!canRunSandbox)("command_execute with the daemon's directory on another disk", () => {
  let base = "", secret = "", appFile = "", app = "", plain = ""
  let gateway: GatewayHandle
  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "linked-home-")))
    const home = join(base, "home"), disk = join(base, "disk"), workspace = join(home, "ws")
    // The app is installed inside the daemon's directory: hiding it must not hide the app.
    const appDir = join(disk, "apps", "one"), dataDir = join(disk, "app-data", "one")
    for (const d of [join(workspace, ".agentproto"), appDir, dataDir]) mkdirSync(d, { recursive: true })
    symlinkSync(disk, join(home, ".agentproto"))
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["cat"] }))
    secret = join(disk, "witness.txt"); writeFileSync(secret, "WITNESS")
    appFile = join(appDir, "own.txt"); writeFileSync(appFile, "OWN-FILE")
    vi.stubEnv("HOME", home)
    vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
    const { createGateway } = await import("../index.js")
    gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, persistPath: join(base, "sessions.json"), resolveAgentAdapter: async () => null })
    const agentSession = () => ({ sessionId: "acp", async *send() { return }, async cancel() {}, async close() {} }) as never
    const boundary = buildAppBoundary({ app: { appId: "@acme/one", dir: appDir, dataDir }, daemonWorkspace: workspace })
    app = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: appDir, agentSession: agentSession(), adapterSlug: "mock", meta: boundaryMeta(boundary) }).id
    plain = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: agentSession(), adapterSlug: "mock" }).id
  }, 60_000)
  afterAll(async () => { await gateway?.stop(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }) })

  async function cat(path: string, sessionId: string): Promise<string> {
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?callerSessionId=${sessionId}`)))
    try {
      const r = (await client.callTool({ name: "command_execute", arguments: { command: "cat", args: [path] } })) as { content: Array<{ text: string }> }
      return r.content.map(c => c.text).join("\n")
    } finally { await client.close() }
  }

  it("does not read it for an app's session, which still reads its own files; the user's session is unchanged", async () => {
    expect(await cat(secret, app)).not.toContain("WITNESS")
    expect(await cat(appFile, app)).toContain("OWN-FILE")
    expect(await cat(secret, plain)).toContain("WITNESS")
  })
})
