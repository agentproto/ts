/**
 * The variables only the host sets for one call (the call token, the caller session, the approval receipt).
 * An app tool gets them from the host for that call, never from the daemon's own environment — and every
 * variable the host sets per call is on the one list the driver layer keeps.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { RESERVED_HOST_ENV } from "@agentproto/driver"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { APP_CALL_TOKEN_ENV, clearCallTokens } from "../approvals/app-calls/tokens.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV } from "../apps/app-call-caller.js"
import { createAppRegistry } from "../apps/registry.js"
import { APP_DATA_BINDINGS_ENV } from "../apps/data-bindings.js"
import { registerAppTools } from "../apps/tools.js"
import { APP_CALLER_SESSION_ENV, APP_DATA_DIR_ENV } from "../sessions/contract.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { appToolModeTarget } from "../tool-mode/index.js"

const APP = "@example/notes"
const HERE = new URL(".", import.meta.url).pathname
/** Per-call values the host sets that say nothing about who is calling: not reserved. */
const NOT_CALL_IDENTITY = new Set([APP_DATA_DIR_ENV, APP_DATA_BINDINGS_ENV])

describe("the list of reserved variables", () => {
  it("names the call-scoped variables", () => {
    expect([...RESERVED_HOST_ENV].sort()).toEqual([APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV, APP_CALLER_SESSION_ENV, APP_CALL_TOKEN_ENV, "AGENTPROTO_APP_APPROVAL_ID"].sort())
  })

  it("holds every variable the host builds into the environment of an app tool for a call", () => {
    const known: Record<string, string> = {
      APP_CALL_TOKEN_ENV, APP_CALLER_SESSION_ENV, APP_DATA_DIR_ENV, APP_DATA_BINDINGS_ENV, APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV,
    }
    const names = new Set<string>()
    for (const file of ["../apps/bundled-tool.ts", "../apps/workflow-tools.ts", "../workflows/subsystem.ts"]) {
      const src = readFileSync(join(HERE, file), "utf8")
      // the calling app's two variables come as one spread of `callerAppEnv(...)`
      if (/\.\.\.callerAppEnv\(/.test(src)) { names.add(APP_CALLER_APP_ENV); names.add(APP_CALLER_APP_PROVED_ENV) }
      for (const m of src.matchAll(/\.\.\.\([^\n]*?\?\s*\{\s*(?:\[([A-Z_]+)\]|(AGENTPROTO_[A-Z_]+))\s*:/g)) {
        const id = m[1]
        if (id !== undefined) {
          expect(known[id], `${id} is a host variable the list does not know how to name: add it to this test and to the reserved list`).toBeDefined()
          names.add(known[id]!)
        } else names.add(m[2]!)
      }
    }
    expect(names.size).toBeGreaterThanOrEqual(5)
    for (const name of names) {
      if (NOT_CALL_IDENTITY.has(name)) continue
      expect(RESERVED_HOST_ENV, `${name} is set by the host for a call: it must be reserved`).toContain(name)
    }
  })
})

describe("an app tool called with nothing set for it by the host", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reserved-host-env-"))
    clearCallTokens()
    installCallGate(createCallGate({
      loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [appToolModeTarget(APP, "probe")]: "allow" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
      chainOf: () => ({ agent: {}, launchers: [] }),
      attestedOperatorOf: () => undefined,
      findApprovalForCall: () => undefined,
    }))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    installCallGate(undefined)
    clearCallTokens()
    rmSync(dir, { recursive: true, force: true })
  })

  async function write(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
    const target = join(dir, ".agentproto", kind, id, file)
    await mkdir(join(target, ".."), { recursive: true })
    await writeFile(target, matter.stringify("", data), "utf8")
  }

  it("sees none of the reserved variables the daemon's own environment holds, and still the others it passes", async () => {
    const names = [...RESERVED_HOST_ENV, "AGENTPROTO_OTHER_SETTING"]
    for (const n of names) vi.stubEnv(n, "invented-in-the-hosts-environment")
    // The tool reports, per name, whether it holds the host's own invented value — never a value. (The call
    // token is minted by the host for this very call, so it may be there: it must not be the inherited one.)
    const script = `console.log(JSON.stringify({ seen: ${JSON.stringify(names)}.filter(n => process.env[n] === "invented-in-the-hosts-environment") }))`
    await write("tools", "probe", "TOOL.md", {
      schema: "agentproto/tool/v1", id: "probe", name: "Probe", description: "Reports which inherited variables it sees.", version: "1.0.0", approval: "auto",
      inputs: { type: "object", properties: {} },
      outputs: { type: "object", required: ["seen"], properties: { seen: { type: "array", items: { type: "string" } } } },
    })
    await write("drivers", "probe-cli", "DRIVER.md", {
      schema: "agentproto/driver/v1", id: "probe-cli", name: "Probe driver", description: "Reports its variables.", version: "1.0.0", kind: "cli",
      implements: [{ tool: "probe", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: names } } } },
    })
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["probe"] } })
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
    const server = new McpServer({ name: "main", version: "0" })
    registerAppTools(server, {
      registry, appRegistry,
      listRegisteredToolIds: async () => ["probe"],
      dispatchTool: async () => ({}),
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    })
    const [c, s] = InMemoryTransport.createLinkedPair()
    await server.connect(s)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(c)
    try {
      const res = await client.callTool({ name: "app_tool_call", arguments: { appId: APP, tool: "probe", args: {} } })
      expect((res as { isError?: boolean }).isError, JSON.stringify(res).slice(0, 400)).toBeFalsy()
      expect(JSON.stringify(res)).toContain("AGENTPROTO_OTHER_SETTING")
      for (const n of RESERVED_HOST_ENV) expect(JSON.stringify(res), n).not.toContain(n)
    } finally {
      await client.close()
      registry.shutdown()
    }
  })
})
