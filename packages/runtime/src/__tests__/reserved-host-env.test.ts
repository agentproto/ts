/**
 * The variables only the host sets for one call (the call token, the caller session, the approval receipt).
 * An app tool gets them from the host for that call, never from the daemon's own environment — and every
 * variable the host sets per call is on the one list the driver layer keeps.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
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
/**
 * Every `AGENTPROTO_*` name written in the code that composes the environment of an app tool, a workflow step or an app service
 * (all of `apps/`, `sessions/env.ts`, `workflows/subsystem.ts`) is either reserved or listed here with its reason. A new name
 * fails the test until someone decides which. The names are read as literals, so a name held only in a constant defined
 * elsewhere is not seen: the constants the host builds into a call environment are imported below and checked by their value.
 */
const NOT_PER_CALL: Readonly<Record<string, string>> = {
  AGENTPROTO_APP_DATA_DIR: "the app's own data directory: the same for every call of the app",
  AGENTPROTO_APP_DATA_BINDINGS: "the app's declared data bindings: the same for every call of the app",
  AGENTPROTO_APP_ID: "the app's own id, stamped on its service: not a caller",
  AGENTPROTO_PUBLIC_URL: "the origin of one exposed service, set when it starts (an inherited one is removed)",
  AGENTPROTO_SESSION_ID: "the id of a session the daemon starts, for its whole life; not one call (an app tool is told its caller by AGENTPROTO_CALLER_SESSION_ID)",
  AGENTPROTO_PARENT_SESSION_ID: "the lineage of a session the daemon starts, for its whole life",
  AGENTPROTO_WORKSPACE_SLUG: "the workspace of a session the daemon starts, for its whole life",
  AGENTPROTO_ADDITIONAL_READ_PATHS: "read paths of a session the daemon starts, for its whole life",
  AGENTPROTO_APP_DATA_ROOT: "a setting the daemon reads; never set on a child",
  AGENTPROTO_APP_SECRETS_ENV_FALLBACK: "a setting the daemon reads; never set on a child",
  AGENTPROTO_APPS_BACKUP: "a setting the daemon reads; never set on a child",
  AGENTPROTO_OPERATOR_APPS: "a setting the daemon reads; never set on a child",
  AGENTPROTO_HOME: "the daemon's home, a setting it reads",
  AGENTPROTO_DIR: "the daemon's home, given to the operator's backup tool, not to an app",
  AGENTPROTO_APP_STATE_DIR: "the state root, given to the operator's backup tool, not to an app",
  AGENTPROTO_APP_DATA_DIRS: "the data directories, given to the operator's backup tool, not to an app",
  AGENTPROTO_WORKFLOW_SUMMARY_MAX_AGE_MS: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_SUMMARY_MAX: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_STEP_OUTPUT_BYTES: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_RUN_RESULT_BYTES: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_RUN_OUTPUT_BUDGET_BYTES: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_OUTPUT_PREVIEW_CHARS: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_ERROR_CHARS: "a limit the daemon reads",
  AGENTPROTO_WORKFLOW_APPROVAL_TTL_MS: "a limit the daemon reads",
}
const NAME = /(?<![A-Z0-9_])AGENTPROTO_[A-Z0-9_]*[A-Z0-9](?![A-Z0-9_])/g

function composingFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== "__tests__") walk(p) } else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(p)
    }
  }
  walk(join(HERE, "../apps"))
  out.push(join(HERE, "../sessions/env.ts"), join(HERE, "../workflows/subsystem.ts"))
  return out
}

describe("the list of reserved variables", () => {
  it("names the call-scoped variables", () => {
    expect([...RESERVED_HOST_ENV].sort()).toEqual([APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV, APP_CALLER_SESSION_ENV, APP_CALL_TOKEN_ENV, "AGENTPROTO_APP_APPROVAL_ID"].sort())
  })

  it("holds every variable the host builds for a call: each name written where the environment of a tool, a step or a service is composed is reserved or excused with its reason", () => {
    const seen = new Set<string>()
    for (const file of composingFiles()) for (const m of readFileSync(file, "utf8").matchAll(NAME)) if (!m[0].endsWith("_ENV")) seen.add(m[0]) // `…_ENV` is a TypeScript identifier, not a variable
    // The constants the host spreads into a call environment, by value (a name held only in a constant is not a literal here).
    for (const name of [APP_CALL_TOKEN_ENV, APP_CALLER_SESSION_ENV, APP_DATA_DIR_ENV, APP_DATA_BINDINGS_ENV, APP_CALLER_APP_ENV, APP_CALLER_APP_PROVED_ENV]) seen.add(name)
    expect(seen.size).toBeGreaterThanOrEqual(10)
    for (const name of seen) {
      if (RESERVED_HOST_ENV.includes(name)) { expect(NOT_PER_CALL[name], `${name} is reserved: it needs no excuse`).toBeUndefined(); continue }
      expect(NOT_PER_CALL[name], `${name} is written where a call environment is composed: reserve it (it is set for one call) or excuse it in NOT_PER_CALL with the reason`).toBeDefined()
    }
    // an excuse for a name that no file writes any more is dead weight
    for (const name of Object.keys(NOT_PER_CALL)) expect(seen.has(name), `${name} is excused but written nowhere`).toBe(true)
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
