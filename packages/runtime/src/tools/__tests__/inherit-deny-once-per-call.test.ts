/**
 * A call reads what its session inherits and the `tools.inheritDeny` setting once, and judges every name it is made under with
 * that one reading; the next call reads again, so a change of the setting is seen by the call that follows it. Made-up sessions and grants.
 */

import type { Grant } from "@agentproto/policy"
import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { grantsForCall, readInheritedNow, type InheritDenyMode, type InheritedRefusals } from "../inherit-deny.js"
import { withToolDenyGate } from "../tool-deny-gate.js"

const deny = (tool: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const OWN = deny("file_write")
const INH = deny("branch_gc")

function counted(initial: InheritDenyMode) {
  const seen = { chain: 0, mode: 0, lines: [] as string[] }
  let mode = initial
  const inherited: InheritedRefusals = {
    grants: () => { seen.chain++; return [INH, OWN] },
    mode: async () => { seen.mode++; return mode },
    report: l => seen.lines.push(l),
  }
  return { seen, inherited, set: (m: InheritDenyMode) => { mode = m } }
}

async function gated(inherited: InheritedRefusals) {
  const server = withToolDenyGate(new McpServer({ name: "once-per-call", version: "0" }), [OWN], "sess_x", undefined, inherited)
  server.tool("branch_gc", async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  const client = new Client({ name: "once-per-call-client", version: "0" })
  await client.connect(c)
  return client
}

describe("what a session inherits and the setting are read once per call", () => {
  it("a gated call walks the chain once and reads the setting once, and the next call reads again", async () => {
    const { seen, inherited, set } = counted("report")
    const client = await gated(inherited)
    const first = await client.callTool({ name: "branch_gc", arguments: {} })
    expect(first.isError).toBeFalsy()
    expect(seen).toMatchObject({ chain: 1, mode: 1 })
    // the operator turns it on: the call that follows sees it
    set("on")
    const second = await client.callTool({ name: "branch_gc", arguments: {} })
    expect(second.isError).toBe(true)
    expect(seen).toMatchObject({ chain: 2, mode: 2 })
    await client.close()
  })

  it("several names judged with one reading do not read again; the reading is a value handed to each", async () => {
    const { seen, inherited } = counted("on")
    const now = await readInheritedNow(inherited)
    for (const tool of ["branch_gc", "other", "another"]) grantsForCall({ own: [OWN], inherited: now, tool, sessionId: "sess_x" })
    expect(seen).toMatchObject({ chain: 1, mode: 1 })
  })

  it("a session that inherits nothing reads no setting", async () => {
    const seen = { mode: 0 }
    const none: InheritedRefusals = { grants: () => [], mode: async () => { seen.mode++; return "on" }, report: () => {} }
    expect(await readInheritedNow(none)).toBeUndefined()
    expect(await readInheritedNow(undefined)).toBeUndefined()
    expect(seen.mode).toBe(0)
  })

  it("under on the grants are the session's own and the inherited ones, each once", async () => {
    const { inherited } = counted("on")
    const now = await readInheritedNow(inherited)
    expect(grantsForCall({ own: [OWN], inherited: now, tool: "x", sessionId: "sess_x" })).toEqual([OWN, INH])
    // under report nothing is added, and one line is written, once, for a tool only the inherited refusals refuse
    const reporting = counted("report")
    const rep = await readInheritedNow(reporting.inherited)
    expect(grantsForCall({ own: [OWN], inherited: rep, tool: "branch_gc", sessionId: "sess_once" })).toEqual([OWN])
    grantsForCall({ own: [OWN], inherited: rep, tool: "branch_gc", sessionId: "sess_once" })
    expect(reporting.seen.lines).toHaveLength(1)
  })
})
