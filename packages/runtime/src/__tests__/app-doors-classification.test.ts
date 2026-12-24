import { afterEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createGateway, type GatewayHandle } from "../index.js"
import { APP_DOORS } from "../apps/isolated/reach.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

/** A property that names an app, one of its runs, or a list of apps. */
const NAMES_AN_APP = /^(appId|callerAppId|appRunId|runId|apps?)$/
/** Names that belong to the app, workflow or schedule families, or that take an app along: classified whether or not this gateway registers them. */
const FAMILIES = /^(app_|workflow_|run_|cron_|routine_|approval_request$|device_offer$|mcp_app_|mcp_imported_|created_tool_call$|desktop_conversation_)/

describe("every tool that takes an app id is classified", () => {
  let gateway: GatewayHandle | undefined
  let dir: string | undefined
  afterEach(async () => {
    await gateway?.stop().catch(() => {})
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it("walks the tools the daemon really registers", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-doors-"))
    gateway = await createGateway({ workspace: dir, specs: [], port: await freePort(), boot: false, persist: false })
    const client = new Client({ name: "app-doors-test", version: "0.0.1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?profile=full`)))
    const { tools } = await client.listTools()
    await client.close()
    expect(tools.length).toBeGreaterThan(300)

    const unclassified: string[] = []
    for (const tool of tools) {
      if (tool.name in APP_DOORS) continue
      const props = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})
      const named = props.filter(p => NAMES_AN_APP.test(p))
      // An `app_*` tool is a member of the family: it must be said what it does with an app, even when it takes none.
      if (named.length > 0 || tool.name.startsWith("app_")) unclassified.push(`${tool.name} (${named.join(",") || "app_ family"})`)
    }
    expect(unclassified, "classify these in APP_DOORS (apps/isolated/reach.ts): controlled, or public with the reason").toEqual([])

    // Tools that need a runner, an adapter or a session to be registered are not in a bare gateway: the daemon's own list of names covers them.
    expect(DAEMON_TOOL_NAMES.filter(n => FAMILIES.test(n) && !(n in APP_DOORS)), "classify these in APP_DOORS (apps/isolated/reach.ts)").toEqual([])
    const names = new Set<string>([...tools.map(t => t.name), ...DAEMON_TOOL_NAMES])
    expect(Object.keys(APP_DOORS).filter(n => !names.has(n)), "a classified name that is no tool any more").toEqual([])
    for (const [name, door] of Object.entries(APP_DOORS)) if ("public" in door) expect(door.public.length, name).toBeGreaterThan(20)
  })
})
