/**
 * A restart under the page's mark brings an agent session back and nothing else, whichever key names the session; without the mark the restart is
 * decided as before.
 */

import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { runAgentSessionsOnly } from "../../lifecycle/agent-only-restart.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { registerSessionTools } from "../../session-tools.js"
import { inProcessTools } from "../../tools/guarded-call/in-process-tools.js"

const sentence = /only an agent session is restarted/

function setUp() {
  const registry = createSessionsRegistry({ persist: false })
  const spawn = (label: string) => registry.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: { sessionId: label, async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }, adapterSlug: "fake", label }).id
  const agent = spawn("worker")
  const terminal = spawn("term")
  ;(registry.get(terminal) as { kind: string }).kind = "pty"
  const bornPty = spawn("born")
  ;(registry.get(bornPty) as { pty?: boolean }).pty = true
  const tools = inProcessTools(async () => {
    const server = new McpServer({ name: "t", version: "0" })
    registerSessionTools(server, { registry, workspace: "/tmp" } as never)
    return server
  })
  const restart = async (args: Record<string, unknown>, marked = true) => JSON.stringify(await (marked ? runAgentSessionsOnly(() => tools.call("session_restart", args)) : tools.call("session_restart", args)))
  return { agent, terminal, bornPty, restart, registry }
}

describe("session_restart under the page's mark", () => {
  it("refuses a terminal row whichever key names it, a blank selector beside a name, and a row whose strategy is a terminal", async () => {
    const { terminal, bornPty, restart, registry } = setUp()
    for (const args of [{ sessionId: terminal }, { id: terminal }, { idOrName: "term" }, { slug: "term" }, { sessionId: "   ", idOrName: "term" }, { sessionId: "", slug: "term" }, { sessionId: bornPty }]) {
      // A blank selector beside a name resolves, in the handler, to no session at all: nothing restarts either way.
      expect(await restart(args), JSON.stringify(args)).toMatch(/only an agent session is restarted|no session/)
    }
    for (const args of [{ sessionId: terminal }, { id: terminal }, { idOrName: "term" }, { slug: "term" }, { sessionId: bornPty }]) expect(await restart(args), JSON.stringify(args)).toMatch(sentence)
    registry.shutdown()
  })

  it("refuses the terminal opt-in, and lets an agent session through", async () => {
    const { agent, restart, registry } = setUp()
    expect(await restart({ sessionId: agent, preferNativeTerminal: true })).toMatch(sentence)
    expect(await restart({ sessionId: agent })).not.toMatch(sentence)
    expect(await restart({ sessionId: agent, preferNativeTerminal: false })).not.toMatch(sentence)
    registry.shutdown()
  })

  it("leaves every other caller as it was", async () => {
    const { terminal, restart, registry } = setUp()
    expect(await restart({ sessionId: terminal }, false)).not.toMatch(sentence)
    registry.shutdown()
  })
})
