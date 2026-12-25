import type { Grant } from "@agentproto/policy"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { expect, it } from "vitest"

import { runWithProof } from "../../../operator-proof/context.js"
import { countedToolNames } from "../../../operator-proof/reserved-acts.js"
import { gateServerFor, withReservedActCounting } from "../../../tools/tool-deny-gate.js"
import { withDoorTools } from "../allowed.js"

it("only takes tools away: the ones left are registered through the gate and the counting it is put on", async () => {
  const handlers = new Map<string, (...a: unknown[]) => unknown>()
  const raw = { tool: (name: string, _d: string, h: (...a: unknown[]) => unknown) => { handlers.set(name, h) } } as unknown as McpServer
  const grants: Grant[] = [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/file_read" }] }]
  let ran = 0
  await runWithProof({ current: () => ({ kind: "app", appId: "@acme/app", sessionId: "sess_a" }) }, async () => {
    const server = withDoorTools(withReservedActCounting(gateServerFor(raw, { callerSessionId: "sess_a", entry: "mcp", grants })))
    for (const name of ["file_read", "file_info", "agent_start"]) server.tool(name, "d", () => { ran += 1; return { content: [] } })
    expect([...handlers.keys()]).toEqual(["file_read", "file_info"])
    expect([...countedToolNames()]).toEqual(["file_read", "file_info"])
    expect(JSON.stringify(await handlers.get("file_read")!({}))).toContain("tool_denied")
    expect(ran).toBe(0)
    await handlers.get("file_info")!({})
    expect(ran).toBe(1)
  })
})
