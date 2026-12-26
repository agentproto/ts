import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, describe, expect, it } from "vitest"

import type { CallerProof } from "../caller.js"
import { configureClaimClassifier } from "../counts.js"
import { runWithProof } from "../context.js"
import { actOfCall, reservedActOf, reservedActsReport, resetReservedActCounts, withReservedActCounting } from "../reserved-acts.js"

afterEach(() => resetReservedActCounts())

describe("reservedActOf", () => {
  it("maps tools to acts", () => {
    expect(reservedActOf("approval_card_decide")).toBe("approval_card_decision")
    expect(reservedActOf("permissions_respond")).toBe("permission_answer")
    expect(reservedActOf("config_set")).toBe("config_write")
    expect(reservedActOf("agent_kill")).toBe("session_drive")
    expect(reservedActOf("agent_prompt")).toBe("session_drive")
    for (const t of ["tunnel_add_hostname", "tunnel_remove_hostname", "tunnel_stop", "tunnel_delete", "tunnel_revoke", "remote_disable", "cron_delete", "auth_profile_refresh_models"]) expect(reservedActOf(t)).toBe("host_exec_and_auth")
    for (const t of ["session_archive", "session_mark_completed"]) expect(reservedActOf(t)).toBe("session_drive")
    for (const t of ["agent_set_model", "agent_set_effort"]) expect(reservedActOf(t)).toBe("config_write")
    expect(reservedActOf("terminal_input")).toBe("session_drive")
    expect(reservedActOf("sandbox_exec")).toBe("host_exec_and_auth")
    // An install on the host's own initiative, or of a plan, is as reserved as the one a user asks for.
    for (const t of ["app_install", "app_provision", "app_install_plan_apply"]) expect(reservedActOf(t)).toBe("host_exec_and_auth")
    expect(reservedActOf("join_token_create")).toBe("host_exec_and_auth")
    for (const t of ["file_write", "file_delete", "device_revoke"]) expect(reservedActOf(t)).toBe("host_exec_and_auth")
    expect(reservedActOf("session_list")).toBeUndefined()
    for (const t of ["approval_cancel", "session_unarchive", "session_set_pinned", "message_reply", "sudo_request", "workflow_start", "workflow_cancel", "workflow_retry", "pair_revoke", "join_token_revoke"]) expect(reservedActOf(t)).toBeDefined()
  })

  it("agent_start only when it asks for an operator, an access or a changed protection", () => {
    expect(reservedActOf("agent_start", [{ adapter: "x" }])).toBeUndefined()
    expect(reservedActOf("agent_start", [{ adapter: "x", commandSandbox: "workspace" }])).toBeUndefined()
    for (const extra of [
      { operator: "someone" },
      { access: "full" },
      { posture: "x" },
      { mode: "auto" },
      { commandSandbox: "off" },
      { hooks: {} },
      { mcpServers: [] },
      { allowPromptFrom: ["a"] },
    ]) {
      expect(reservedActOf("agent_start", [{ adapter: "x", ...extra }])).toBe("operator_launch")
    }
  })
})

describe("actOfCall: a tool is a reserved act, a known read, or unclassified", () => {
  it("classifies by default as unclassified, so a new or renamed tool stays visible", () => {
    expect(actOfCall("config_set")).toBe("config_write")
    expect(actOfCall("session_list")).toBeUndefined()
    expect(actOfCall("a_tool_added_next_month")).toBe("unclassified")
    expect(actOfCall("config_set_renamed")).toBe("unclassified")
  })
})

describe("withReservedActCounting", () => {
  async function call(proof: CallerProof | undefined, tool = "config_set"): Promise<void> {
    const server = new McpServer({ name: "t", version: "0" })
    let ran = 0
    withReservedActCounting(server).tool(tool, "d", async () => {
      ran++
      return { content: [{ type: "text" as const, text: "ok" }] }
    })
    const registered = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> })._registeredTools[tool]!
    const run = () => registered.handler({}, {})
    if (proof) await runWithProof({ current: () => proof }, run)
    else await run()
    expect(ran).toBe(1)
  }

  it("counts an anonymous call as would-be-refused and still runs the handler", async () => {
    await call({ kind: "anonymous" })
    const r = reservedActsReport().reservedActs.config_write!
    expect(r).toMatchObject({ calls: 1, wouldBeRefused: 1, byProof: { anonymous: 1 }, via: { config_set: 1 } })
  })

  it("an invalid proof is counted as invalid, not anonymous", async () => {
    await call({ kind: "invalid", of: "operator-proof" })
    const r = reservedActsReport().reservedActs.config_write!
    expect(r.byProof).toEqual({ invalid: 1 })
    expect(r.wouldBeRefused).toBe(1)
  })

  it("a proven operator is counted, but would not be refused", async () => {
    await call({ kind: "operator" })
    expect(reservedActsReport().reservedActs.config_write).toMatchObject({ calls: 1, wouldBeRefused: 0, byProof: { operator: 1 } })
  })

  it("a claim is counted with its class; an undelivered claim is shown apart and not in would-be-refused", async () => {
    configureClaimClassifier(id => (id === "u" ? "undelivered" : id === "e" ? "external" : "unknown"))
    await call({ kind: "claim", claimedSessionId: "e" })
    await call({ kind: "claim", claimedSessionId: "u" })
    await call({ kind: "claim", claimedSessionId: "zzz" })
    const r = reservedActsReport().reservedActs.config_write!
    expect(r.calls).toBe(3)
    expect(r.claimClasses).toEqual({ external: 1, undelivered: 1, unknown: 1 })
    expect(r.undeliveredClaims).toBe(1)
    expect(r.wouldBeRefused).toBe(2)
    configureClaimClassifier(() => "unknown")
  })

  it("an unclassified tool is counted under its own name", async () => {
    await call({ kind: "anonymous" }, "tool_nobody_classified")
    expect(reservedActsReport().reservedActs.unclassified).toMatchObject({ calls: 1, via: { tool_nobody_classified: 1 } })
  })

  it("a proven session is not counted; outside a request nothing is counted; a known read is counted under local_read only", async () => {
    await call({ kind: "session", sessionId: "s" })
    await call(undefined)
    await call({ kind: "anonymous" }, "session_list") // a known read
    for (const [act, c] of Object.entries(reservedActsReport().reservedActs)) expect(c.calls, act).toBe(act === "local_read" ? 1 : 0)
    expect(reservedActsReport().reservedActs.local_read).toMatchObject({ wouldBeRefused: 1, via: { session_list: 1 } })
  })

  it("the report holds counts only", () => {
    expect(JSON.stringify(reservedActsReport())).not.toMatch(/secret|credential|token|session-id|"v1\./i)
  })
})
