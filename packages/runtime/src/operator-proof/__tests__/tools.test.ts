/** The act table against the tools a real gateway registers, eager and deferred. */
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { DAEMON_TOOL_NAMES } from "../../tools/daemon-tool-names.generated.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders, operatorCredentialPath, OPERATOR_CREDENTIAL_HEADER } from "../client.js"
import { actOfCall, ACT_OF_TOOL, RESERVED_ACT_IDS, countedToolNames, reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

describe("reserved acts on a real gateway", () => {
  let home: string
  let prev: string | undefined
  let gw: GatewayHandle | undefined
  const dirs: string[] = []

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "op-gw-home-"))
    dirs.push(home)
    prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    resetReservedActCounts()
  })
  afterEach(async () => {
    await gw?.stop().catch(() => {})
    gw = undefined
    if (prev === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prev
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  async function boot(deferredTools?: { alwaysOn?: readonly string[] }): Promise<GatewayHandle> {
    const workspace = await mkdtemp(join(tmpdir(), "op-gw-ws-"))
    dirs.push(workspace)
    gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, ...(deferredTools ? { deferredTools } : {}) })
    return gw
  }

  /** A client whose every request carries a proof of that request, like the bridge. */
  async function connect(url: string, signed: boolean, query = ""): Promise<Client> {
    const client = new Client({ name: "op-test", version: "0" })
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp${query}`), {
      fetch: (input, init) => {
        if (!signed) return fetch(input, init)
        const extra = operatorCredentialHeaders({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, env: {} })
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(extra)) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    })
    await client.connect(transport)
    return client
  }

  const respond = async (c: Client): Promise<void> => {
    await c.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }).catch(() => {})
  }

  it("a boot without persistence (a test) never creates the credential file; a persisted boot does", async () => {
    await boot()
    expect(existsSync(operatorCredentialPath())).toBe(false)
    await gw!.stop()
    const workspace = await mkdtemp(join(tmpdir(), "op-gw-ws-"))
    dirs.push(workspace)
    gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: true })
    expect(existsSync(operatorCredentialPath())).toBe(true)
  })

  it("counts anonymous, proven-operator, claim and invalid callers apart; nothing is refused", async () => {
    ensureOperatorCredentialFile()
    const g = await boot()
    for (const [signed, query] of [[false, ""], [true, ""], [false, "?callerSessionId=someone-else"]] as const) {
      const c = await connect(g.url, signed, query)
      await respond(c)
      await c.close()
    }
    const bad = await fetch(`${g.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", [OPERATOR_CREDENTIAL_HEADER]: "v1.1.00" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    await bad.text()
    // The counters are read on the server's `finish` event, which can land after the client has the body: wait for it.
    await vi.waitFor(() => expect(reservedActsReport().callerProofs.invalid).toBeGreaterThanOrEqual(1))
    const act = reservedActsReport().reservedActs.permission_answer!
    expect(act.byProof.anonymous).toBeGreaterThanOrEqual(1)
    expect(act.byProof.operator).toBeGreaterThanOrEqual(1)
    expect(act.byProof.claim).toBeGreaterThanOrEqual(1)
    expect(act.wouldBeRefused).toBe((act.byProof.anonymous ?? 0) + (act.byProof.claim ?? 0) + (act.byProof.invalid ?? 0) - act.undeliveredClaims)
    expect(reservedActsReport().callerProofs.invalid).toBeGreaterThanOrEqual(1)
  })

  /** Tools a plain boot does not register: they need a pairing registry, a workflow runner, the sudo gate or the cards surface. */
  const CONDITIONAL = new Set(["approval_card_decide", "approval_card_list", "workflow_run_file", "pair_confirm", "pair_offer", "join_token_create", "device_add", "device_revoke", "pair_revoke", "pair_decline", "join_token_revoke", "sudo_request", "workflow_start", "workflow_cancel", "workflow_retry", "workflow_escalation_resolve"])

  const checkTable = (): void => {
    const names = countedToolNames()
    const all = [...Object.keys(ACT_OF_TOOL), "agent_start"]
    // No typo: every name is a tool the daemon declares.
    expect(all.filter(n => !(DAEMON_TOOL_NAMES as readonly string[]).includes(n) && n !== "approval_card_decide" && n !== "approval_card_list")).toEqual([])
    // Every other name went through the counter on a real boot.
    expect(all.filter(n => !CONDITIONAL.has(n) && !names.has(n))).toEqual([])
  }

  it("every tool of the table is a real tool and passes the counter on a real boot, eager (plus the cards surface)", async () => {
    const g = await boot()
    const c = await connect(g.url, false)
    await c.listTools()
    await c.close()
    const cards = await connect(g.url, false, "?surface=approval-cards")
    await cards.listTools()
    await cards.close()
    checkTable()
    expect(countedToolNames().has("approval_card_decide")).toBe(true)
  })

  /** Written, not sliced from the registration order: tools with no effect and no required argument. */
  const HARMLESS_UNCLASSIFIED = ["followup_list", "tool_modes_get", "model_roles"] as const

  it("every tool the real server registers is a reserved act, a known read or unclassified (checked by name, no call)", async () => {
    const g = await boot()
    const c = await connect(g.url, false)
    const { tools } = await c.listTools()
    await c.close()
    const classes = tools.map(t => ({ name: t.name, act: actOfCall(t.name) }))
    expect(classes.some(t => t.act === "unclassified")).toBe(true)
    expect(classes.every(t => t.act === undefined || RESERVED_ACT_IDS.includes(t.act))).toBe(true)
  })

  it("a harmless unclassified tool called on the real server is counted under its own name", async () => {
    const g = await boot()
    const c = await connect(g.url, false)
    const names = (await c.listTools()).tools.map(t => t.name)
    for (const name of HARMLESS_UNCLASSIFIED) {
      expect(names).toContain(name)
      expect(actOfCall(name)).toBe("unclassified")
      await c.callTool({ name, arguments: {} }).catch(() => {})
    }
    await c.close()
    const via = reservedActsReport().reservedActs.unclassified!.via
    for (const name of HARMLESS_UNCLASSIFIED) expect(via[name]).toBeGreaterThanOrEqual(1)
  })

  it("and with deferred tools, where tools/list hides most of them", async () => {
    const g = await boot({})
    const c = await connect(g.url, false)
    const listed = (await c.listTools()).tools.map(t => t.name)
    await c.close()
    expect(listed).not.toContain("terminal_input")
    checkTable()
  })
})
