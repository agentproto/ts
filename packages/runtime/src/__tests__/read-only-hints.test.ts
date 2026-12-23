import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { createActionGate, createDefaultActionRegistry } from "../permissions/action-gate.js"
import { READ_ONLY_NATIVE_TOOLS } from "../permissions/default-action-declarations.js"
import { TOOL_FAMILY_DOCS } from "../tool-docs/index.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"
import { READ_ONLY_HINT_TOOLS, withReadOnlyHints } from "../tools/read-only-hints.js"
import { withDeferredTools } from "../tools/deferred-tools.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"

describe("the list of tools announced as reads", () => {
  it("names real daemon tools, once each", () => {
    const real = new Set<string>(DAEMON_TOOL_NAMES)
    expect(READ_ONLY_HINT_TOOLS.filter(n => !real.has(n))).toEqual([])
    expect(new Set(READ_ONLY_HINT_TOOLS).size).toBe(READ_ONLY_HINT_TOOLS.length)
  })

  it("is a subset of the audited no-effect declarations, and none is declared as a mutation", () => {
    const registry = createDefaultActionRegistry()
    for (const name of READ_ONLY_HINT_TOOLS) {
      expect(READ_ONLY_NATIVE_TOOLS, name).toContain(name)
      expect(registry.lookup(`agentproto/${name}`)?.effect, name).toBe("none")
    }
  })

  it("is documented as a read wherever the tool docs describe the tool", () => {
    const effects = new Map<string, string>()
    for (const family of TOOL_FAMILY_DOCS) {
      for (const [name, doc] of Object.entries(family.tools)) effects.set(name, doc.effect)
    }
    for (const name of READ_ONLY_HINT_TOOLS) {
      if (effects.has(name)) expect(effects.get(name), name).toBe("read")
    }
  })

  it("keeps out the tools that look like reads and are not", () => {
    for (const name of [
      "fetch_page", "web_search", "inbox_list", "inbox_ack", "summarize_session", "usage_rollup", "config_get",
      "approval_get", "permissions_list", "device_list", "pair_list", "join_token_list", "tunnel_list", "remote_status",
      "app_data_read", "app_state_get", "app_catalog", "catalog_models", "memory_search", "terminal_output", "agent_output",
      "tool_calls_list", "session_gc_status", "host_load", "daemon_health", "mcp_imported_tool_list", "file_read",
      "session_events_poll", "quota_status", "session_flag_status", "auth_profile_list", "model_list_list",
    ]) {
      expect(READ_ONLY_HINT_TOOLS, name).not.toContain(name)
    }
  })

  it("keeps every tool that returns content of a session, run, memory or artifact out, by name", () => {
    for (const name of [
      "transcript_read", "transcript_search", "session_search", "session_recap", "command_log_tail", "memory_read",
      "memory_list", "run_events", "workflow_artifact_get", "session_artifact_list", "session_commands",
      "session_queue_list", "session_list", "conversation_status", "jury_status", "review_status", "cron_get", "cron_list",
      "command_list", "agent_sessions_list", "terminal_sessions_list", "task_list", "workflow_status",
      "workflow_list", "policy_status", "policy_list", "routine_list",
    ]) {
      expect(READ_ONLY_HINT_TOOLS, name).not.toContain(name)
    }
  })

  it("does not change what the action gate answers for any annotated tool", () => {
    const gate = createActionGate({ mode: "enforce" })
    for (const name of READ_ONLY_HINT_TOOLS) {
      const input = { site: "native" as const, tool: `agentproto/${name}`, callerSessionId: "s" }
      const without = gate.decide(input)
      const withHint = gate.decide({ ...input, readOnlyHint: true })
      expect({ verdict: withHint.verdict, classification: withHint.classification }, name).toEqual({
        verdict: without.verdict,
        classification: without.classification,
      })
    }
  })
})

async function listed(server: McpServer): Promise<Map<string, { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined>> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "read-only-hints", version: "0" })
  await client.connect(clientTransport)
  const { tools } = await client.listTools()
  await client.close()
  return new Map(tools.map(t => [t.name, t.annotations]))
}

describe("withReadOnlyHints", () => {
  const handler = async () => ({ content: [{ type: "text" as const, text: "{}" }] })

  it("annotates the listed tools however they are registered, and only those", async () => {
    const server = new McpServer({ name: "t", version: "0" })
    const wrapped = withReadOnlyHints(server)
    wrapped.tool("session_tree", "d", { q: z.string().optional() }, handler)
    wrapped.registerTool("session_usage", { description: "d" }, handler)
    wrapped.tool("tool_help", handler)
    wrapped.tool("agent_kill", "d", { id: z.string() }, async () => ({ content: [{ type: "text" as const, text: "{}" }] }))
    wrapped.registerTool("session_kill_all", { description: "d" }, handler)
    const tools = await listed(server)
    expect(tools.get("session_tree")?.readOnlyHint).toBe(true)
    expect(tools.get("session_usage")?.readOnlyHint).toBe(true)
    expect(tools.get("tool_help")?.readOnlyHint).toBe(true)
    expect(tools.get("agent_kill")?.readOnlyHint).toBeUndefined()
    expect(tools.get("session_kill_all")?.readOnlyHint).toBeUndefined()
  })

  it("keeps an annotation the registration already carries", async () => {
    const server = new McpServer({ name: "t", version: "0" })
    const wrapped = withReadOnlyHints(server)
    wrapped.registerTool("session_usage", { description: "d", annotations: { readOnlyHint: false, destructiveHint: true } }, handler)
    wrapped.registerTool("role_list", { description: "d", annotations: { destructiveHint: false } }, handler)
    const tools = await listed(server)
    expect(tools.get("session_usage")).toMatchObject({ readOnlyHint: false, destructiveHint: true })
    expect(tools.get("role_list")).toMatchObject({ readOnlyHint: true, destructiveHint: false })
  })

  it("leaves the deny gate working under it: a denied tool is still refused and still announced", async () => {
    const server = new McpServer({ name: "t", version: "0" })
    const wrapped = withReadOnlyHints(withToolDenyGate(server, [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/session_tree" }] }], "s"))
    wrapped.tool("session_tree", "d", { q: z.string().optional() }, handler)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "read-only-hints", version: "0" })
    await client.connect(clientTransport)
    const listing = await client.listTools()
    expect(listing.tools.find(t => t.name === "session_tree")?.annotations?.readOnlyHint).toBe(true)
    const res = await client.callTool({ name: "session_tree", arguments: {} })
    expect(JSON.stringify(res.content)).toContain("tool_denied")
    await client.close()
  })

  it("keeps the annotation when tools are deferred: tools/list and tool_search carry it", async () => {
    const server = new McpServer({ name: "t", version: "0" })
    const deferred = withDeferredTools(withReadOnlyHints(server), { alwaysOn: ["session_tree"] })
    deferred.tool("session_tree", "d", { q: z.string().optional() }, handler)
    deferred.tool("session_usage", "d", { q: z.string().optional() }, handler)
    deferred.tool("agent_kill", "d", { id: z.string() }, handler)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "read-only-hints", version: "0" })
    await client.connect(clientTransport)
    const { tools } = await client.listTools()
    expect(tools.find(t => t.name === "session_tree")?.annotations?.readOnlyHint).toBe(true)
    const found = await client.callTool({ name: "tool_search", arguments: { query: "select:session_usage,agent_kill" } })
    const text = (found as { content: Array<{ text: string }> }).content[0]!.text
    const hits = (JSON.parse(text) as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools
    expect(hits.find(t => t.name === "session_usage")?.annotations?.readOnlyHint).toBe(true)
    expect(hits.find(t => t.name === "agent_kill")?.annotations).toBeUndefined()
    await client.close()
  })
})
