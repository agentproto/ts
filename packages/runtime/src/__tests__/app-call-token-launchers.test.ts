/**
 * The call token keeps, on the daemon's side only, every session behind the run the calling tool is a step of: an app tool called
 * through `app_tool_call` inside a step of a run, and a tool step of a run. A real driver process holds the call open while the
 * token is read back from the daemon's table.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, expect, it } from "vitest"

import { APP_CALL_TOKEN_ENV, clearCallTokens, verifyCallToken } from "../approvals/app-calls/tokens.js"
import { createAppRegistry } from "../apps/registry.js"
import { registerAppTools } from "../apps/tools.js"
import { withRunLaunchers } from "../orchestration/run-launchers-context.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

const APP = "@example/notes"
let dir: string

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "app-call-token-launchers-"))
  clearCallTokens()
  const script = [
    'var fs = require("fs"); var d = ' + JSON.stringify(dir) + ';',
    `var t = process.env.${APP_CALL_TOKEN_ENV} || "none";`,
    'fs.writeFileSync(d + "/token.tmp", t); fs.renameSync(d + "/token.tmp", d + "/token.txt");',
    'var iv = setInterval(function () { if (!fs.existsSync(d + "/go")) return; clearInterval(iv); console.log(JSON.stringify({ ok: true })); }, 20);',
  ].join(" ")
  await writeManifest("tools", "send", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "send", name: "Send", description: "Sends a note.", version: "1.0.0", approval: "auto",
    inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} },
  })
  await writeManifest("drivers", "send-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "send-cli", name: "Send driver", description: "Holds the call open.", version: "1.0.0", kind: "cli",
    implements: [{ tool: "send", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } },
  })
})
afterEach(() => {
  clearCallTokens()
  rmSync(dir, { recursive: true, force: true })
})

it("an app tool called through app_tool_call inside a step of a run gets a token that keeps the sessions behind the run", async () => {
  const appRegistry = createAppRegistry({ persist: false })
  appRegistry.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["send"] } })
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const server = new McpServer({ name: "main", version: "0" })
  registerAppTools(server, {
    registry, appRegistry, listRegisteredToolIds: async () => ["send"], dispatchTool: async () => ({}),
    loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
  })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(c)
  const behind = [{ sessionId: "sess_first", proved: true, denyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/app_call" }] }] }, { sessionId: "sess_second", proved: false }]
  const pending = withRunLaunchers(behind, () => client.callTool({ name: "app_tool_call", arguments: { appId: APP, tool: "send", args: {} } }))
  let token: string | undefined
  for (let i = 0; i < 400 && token === undefined; i++) {
    if (existsSync(join(dir, "token.txt"))) token = readFileSync(join(dir, "token.txt"), "utf8") || undefined
    else await new Promise(r => setTimeout(r, 15))
  }
  const checked = verifyCallToken(token)
  expect(checked.ok).toBe(true)
  if (checked.ok) {
    expect(checked.grant.launchers?.map(l => [l.sessionId, l.proved])).toEqual([["sess_first", true], ["sess_second", false]])
    expect(checked.grant.launchers?.[0]?.denyGrants).toHaveLength(1)
  }
  writeFileSync(join(dir, "go"), "")
  await pending
  await client.close()
  registry.shutdown()
  // the list is the daemon's own record: it is not in what the app's tool is given or what the call answers
  expect(JSON.stringify(await pending)).not.toContain("sess_first")
})
