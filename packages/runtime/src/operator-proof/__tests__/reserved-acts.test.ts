import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { IncomingMessage } from "node:http"
import { afterEach, describe, expect, it } from "vitest"

import { runWithRequestProof } from "../context.js"
import { reservedActOf, reservedActsReport, resetReservedActCounts, withReservedActCounting } from "../reserved-acts.js"

const fakeReq = (headers: Record<string, string> = {}, url = "/mcp", remote = "127.0.0.1"): IncomingMessage =>
  ({ headers, url, socket: { remoteAddress: remote } }) as unknown as IncomingMessage

afterEach(() => resetReservedActCounts())

describe("reservedActOf", () => {
  it("maps tools to acts; agent_start only when it names an operator", () => {
    expect(reservedActOf("approval_card_decide")).toBe("approval_card_decision")
    expect(reservedActOf("permissions_respond")).toBe("permission_answer")
    expect(reservedActOf("config_set")).toBe("config_write")
    expect(reservedActOf("agent_kill")).toBe("session_drive")
    expect(reservedActOf("command_execute")).toBe("host_exec_and_auth")
    expect(reservedActOf("session_list")).toBeUndefined()
    expect(reservedActOf("agent_start", [{ adapter: "x" }])).toBeUndefined()
    expect(reservedActOf("agent_start", [{ adapter: "x", operator: "someone" }])).toBe("operator_launch")
  })
})

describe("withReservedActCounting", () => {
  async function call(req: IncomingMessage | undefined, tool = "config_set"): Promise<string> {
    const server = new McpServer({ name: "t", version: "0" })
    let ran = 0
    withReservedActCounting(server).tool(tool, "d", async () => {
      ran++
      return { content: [{ type: "text" as const, text: "ok" }] }
    })
    const registered = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> })._registeredTools[tool]!
    const run = () => registered.handler({}, {})
    if (req) await runWithRequestProof(req, run)
    else await run()
    expect(ran).toBe(1)
    return "ok"
  }

  it("counts anonymous calls as 'would have been refused' and still runs the handler", async () => {
    await call(fakeReq())
    const r = reservedActsReport().reservedActs.config_write!
    expect(r.calls).toBe(1)
    expect(r.wouldBeRefused).toBe(1)
    expect(r.byProof.anonymous).toBe(1)
  })

  it("an invalid operator secret counts as would-be-refused, not as anonymous", async () => {
    await call(fakeReq({ "x-agentproto-operator-credential": "wrong-wrong-wrong-wrong-wrong-wrong-wrong" }))
    const r = reservedActsReport().reservedActs.config_write!
    expect(r.byProof.invalid).toBe(1)
    expect(r.byProof.anonymous).toBeUndefined()
    expect(r.wouldBeRefused).toBe(1)
  })

  it("a bare claim is not an anonymous-operator call and is not counted", async () => {
    await call(fakeReq({}, "/mcp?callerSessionId=abc"))
    expect(reservedActsReport().reservedActs.config_write!.calls).toBe(0)
    expect(reservedActsReport().callerProofs.claim).toBe(1)
  })

  it("outside a request nothing is counted; a non-reserved tool is never counted", async () => {
    await call(undefined)
    await call(fakeReq(), "session_list")
    for (const c of Object.values(reservedActsReport().reservedActs)) expect(c.calls).toBe(0)
  })

  it("the report holds counts only", () => {
    expect(JSON.stringify(reservedActsReport())).not.toMatch(/secret|token/i)
  })
})
