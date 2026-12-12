/**
 * `followup_*` MCP tools: identity comes from the caller's agent label, never
 * the session id; the surface has no path to a human's answer; the redate
 * bound survives closing the session and reopening another.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createFollowupLedger, registerFollowupTools, type FollowupLedger } from "../followups/index.js"

let home: string
let clients: Client[]
const labels = new Map<string, string | undefined>([
  ["sess_1", "Ops"],
  ["sess_2", "ops"], // the same agent, a later session
  ["sess_3", "writer"],
  ["sess_anon", undefined],
])

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fu-tools-"))
  clients = []
})
afterEach(async () => {
  for (const c of clients) await c.close()
  rmSync(home, { recursive: true, force: true })
})

async function connect(ledger: FollowupLedger | undefined, callerSessionId?: string): Promise<Client> {
  const server = new McpServer({ name: "followups-test", version: "0.0.0" })
  registerFollowupTools(server, {
    ...(ledger ? { ledger } : {}),
    ...(callerSessionId ? { callerSessionId } : {}),
    resolveAgentId: id => labels.get(id),
  })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const c = new Client({ name: "t", version: "0.0.0" })
  await c.connect(ct)
  clients.push(c)
  return c
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    const res = await c.callTool({ name, arguments: args })
    const text = (res as { content?: Array<{ type: string; text?: string }> }).content?.find(x => x.type === "text")?.text ?? "{}"
    return JSON.parse(text) as Record<string, unknown>
  } catch (err) {
    return { rejected: String(err) }
  }
}

describe("followup tools", () => {
  it("exposes open, list, get, close and redate; the only answering tool is the test channel's, which refuses any real approval (followups-test-channel.test.ts)", async () => {
    const c = await connect(createFollowupLedger({ homeDir: home }), "sess_1")
    const names = (await c.listTools()).tools.map(t => t.name).sort()
    expect(names).toEqual(["followup_close", "followup_get", "followup_list", "followup_open", "followup_redate", "followup_test_channel"])
  })

  it("owns by agent identity, not by session id", async () => {
    const c = await connect(createFollowupLedger({ homeDir: home }), "sess_1")
    const f = await call(c, "followup_open", { kind: "commitment", title: "Re-check", dueIn: "PT2H" })
    expect(f.owner).toBe("ops")
    expect(f.owner).not.toBe("sess_1")
  })

  it("refuses a session that carries no agent identity", async () => {
    const c = await connect(createFollowupLedger({ homeDir: home }), "sess_anon")
    expect((await call(c, "followup_open", { kind: "commitment", title: "x", dueIn: "PT2H" })).error).toBe("no_agent_identity")
  })

  it("a second agent cannot read or close the first one's follow-up", async () => {
    const ledger = createFollowupLedger({ homeDir: home })
    const a = await connect(ledger, "sess_1")
    const w = await connect(ledger, "sess_3")
    const f = await call(a, "followup_open", { kind: "commitment", title: "mine", dueIn: "PT2H" })
    expect((await call(w, "followup_get", { id: f.id })).error).toBe("followup_not_found")
    expect((await call(w, "followup_close", { id: f.id, outcome: "released", reason: "x" })).error).toBe("followup_not_found")
    expect(((await call(w, "followup_list", {})).followups as unknown[]).length).toBe(0)
    expect((await call(w, "followup_list", { owner: "ops" })).error).toBe("forbidden")
  })

  it("redate beyond the bound is refused, even after the session closed and a later session of the same agent reopened", async () => {
    let ledger = createFollowupLedger({ homeDir: home })
    let c = await connect(ledger, "sess_1")
    const f = await call(c, "followup_open", { kind: "commitment", title: "Ship it", dueIn: "P1D" })
    expect((await call(c, "followup_redate", { id: f.id, dueIn: "P2D", reason: "one" })).redates).toBe(1)
    expect((await call(c, "followup_redate", { id: f.id, dueIn: "P3D", reason: "two" })).redates).toBe(2)
    await c.close() // the session is closed
    ledger = createFollowupLedger({ homeDir: home }) // and the daemon restarted
    c = await connect(ledger, "sess_2") // a later session of the same agent
    const third = await call(c, "followup_redate", { id: f.id, dueIn: "P4D", reason: "three" })
    expect(third.error).toBe("redate_limit")
    // closing released then reopening the same commitment does not reset the count either
    await call(c, "followup_close", { id: f.id, outcome: "released", reason: "reopen" })
    const again = await call(c, "followup_open", { kind: "commitment", title: "Ship it", dueIn: "P1D" })
    expect(again.redates).toBe(2)
    expect((await call(c, "followup_redate", { id: again.id, dueIn: "P2D", reason: "four" })).error).toBe("redate_limit")
  })

  it("closing kept needs evidence; answering is not an outcome the schema accepts", async () => {
    const c = await connect(createFollowupLedger({ homeDir: home }), "sess_1")
    const f = await call(c, "followup_open", { kind: "commitment", title: "t", dueIn: "PT2H" })
    expect((await call(c, "followup_close", { id: f.id, outcome: "kept" })).error).toBe("evidence_required")
    for (const outcome of ["answered", "declined", "dropped"]) {
      const res = await call(c, "followup_close", { id: f.id, outcome })
      expect(res.rejected ?? res.error).toBeDefined()
      expect(res.outcome).toBeUndefined()
    }
    const ok = await call(c, "followup_close", { id: f.id, outcome: "kept", evidence: [{ kind: "commit", ref: "abc" }] })
    expect(ok.outcome).toBe("kept")
  })

  it("a question wait has no outcome while unanswered and cannot be read as consent", async () => {
    const c = await connect(createFollowupLedger({ homeDir: home }), "sess_1")
    const w = await call(c, "followup_open", {
      kind: "wait",
      title: "Pick a plan",
      options: [{ id: "a", label: "Plan A" }],
      ifUnanswered: "the plan stays undecided",
    })
    const got = await call(c, "followup_get", { id: w.id })
    expect(got.state).toBe("open")
    expect(got.outcome).toBeUndefined()
    expect(got.principal).toBe("owner")
    // an agent cannot pick the human
    expect((await call(c, "followup_open", { kind: "wait", title: "x", principal: "boss", options: [{ id: "a", label: "A" }], ifUnanswered: "u" })).error).toBe("forbidden")
  })

  it("the operator (no caller session) lists every wait of a principal", async () => {
    const ledger = createFollowupLedger({ homeDir: home })
    const a = await connect(ledger, "sess_1")
    await call(a, "followup_open", { kind: "wait", title: "q1", options: [{ id: "a", label: "A" }], ifUnanswered: "u" })
    const op = await connect(ledger)
    const res = await call(op, "followup_list", { principal: "owner" })
    expect((res.waits as unknown[]).length).toBe(1)
  })

  it("registers but answers 'not available' when the ledger could not be opened", async () => {
    const c = await connect(undefined, "sess_1")
    expect((await call(c, "followup_list", {})).error).toBe("followup ledger not available")
  })
})
