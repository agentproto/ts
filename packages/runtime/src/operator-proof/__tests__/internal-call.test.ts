/**
 * A call the daemon makes itself (a scheduled job, a routine, a resumed run)
 * comes from no request: nobody is there to answer in the owner's place.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { inProcessTools } from "../../tools/guarded-call/in-process-tools.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { withReservedActCounting } from "../reserved-acts.js"

let home: string
let prev: string | undefined
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "internal-call-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  await rm(home, { recursive: true, force: true })
})

/** Call `name` the way a scheduled job does; say whether its handler ran. */
async function internally(name: string, args: Record<string, unknown> = {}): Promise<{ ran: boolean; text: string }> {
  const server = new McpServer({ name: "internal", version: "0" })
  const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
  withReservedActCounting(server).registerTool(name, {}, handler)
  // With no input schema the SDK's handler takes only `extra`; the dispatch passes the inputs first all the same.
  const out = (await inProcessTools(async () => server).call(name, args)) as { content: Array<{ text: string }> }
  return { ran: handler.mock.calls.length > 0, text: out.content[0]!.text }
}

describe("an internal call", () => {
  it.each(["approval_card_decide", "approval_card_list", "approval_cancel", "policy_ack", "permissions_respond", "workflow_escalation_resolve"])(
    "does not reach %s",
    async name => {
      const res = await internally(name)
      expect(res.text).toContain("operator_proof_required")
      expect(res.ran).toBe(false)
    },
  )

  it("does not attach a policy that commits without acknowledgement", async () => {
    const res = await internally("policy_attach", { then: "commit", commit: { requireHumanAck: false } })
    expect(res.text).toContain("operator_proof_required")
    expect(res.ran).toBe(false)
  })

  it("still attaches a policy that asks first, and calls other tools", async () => {
    expect((await internally("policy_attach", { then: "commit", commit: {} })).ran).toBe(true)
    expect((await internally("session_list")).ran).toBe(true)
  })
})
