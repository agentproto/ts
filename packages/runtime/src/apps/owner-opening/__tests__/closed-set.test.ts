import { describe, expect, it } from "vitest"

import { READ_ONLY_NATIVE_TOOLS } from "../../../permissions/default-action-declarations.js"
import { DAEMON_TOOL_NAMES } from "../../../tools/daemon-tool-names.generated.js"
import { OWN_APP_READS } from "../own-app.js"
import { closedHostReason, CLOSED_HOST_TOOLS, hostReadArgs, hostReadArgsProblem, NOT_OPENED_YET, OPEN_HOST_READS, OPEN_READ_ARGS, OWNER_DATA_PLANE_TOOLS, OWNER_PAGE_HOST_TOOLS, ownerPageClosedTool } from "../closed-set.js"

describe("the registry owner's host tool boundary", () => {
  it("classifies every daemon tool in exactly one group", () => {
    for (const name of DAEMON_TOOL_NAMES) {
      const refusal = ownerPageClosedTool(name)
      expect(Number(OWNER_PAGE_HOST_TOOLS.has(name)) + Number(refusal !== undefined), name).toBe(1)
      if (refusal) expect(refusal.reason.length, name).toBeGreaterThan(10)
    }
  })

  it.each(["permissions_respond", "approval_consume", "approval_cancel", "workflow_escalation_resolve", "run_request_input"])("keeps %s on its approval card", tool => {
    expect(ownerPageClosedTool(tool)?.where).toBe("approval-card")
  })

  it.each(["device_add", "pair_confirm", "config_set", "tool_modes_set", "approval_rules_propose", "auth_profile_update", "app_link_mint", "mcp_app_tool_call"])("keeps %s in the paired browser", tool => {
    expect(ownerPageClosedTool(tool)?.where).toBe("paired-browser")
  })
})

describe("the host reads that are open to an owner's key", () => {
  // Frozen on purpose: a new host read must be classified by hand, in `closed-set.ts`, after reading what it returns. Adding a name here is that decision.
  it("is exactly this list", () => {
    expect([...OPEN_HOST_READS].sort()).toEqual([
      "activities_list", "adapter_list", "adapter_models", "agent_output", "app_catalog", "app_data_list", "app_data_read", "app_list", "app_session_events", "app_state_get", "app_state_list", "app_status",
      "catalog_models", "catalog_provider_models", "cron_list", "daemon_health", "harness_capabilities", "harness_list", "harness_models", "harness_preset_list",
      "host_load", "routine_list", "session_artifact_list", "session_list", "task_list", "tool_help", "usage_rollup", "user_preset_list", "workflow_artifact_get", "workflow_list", "workflow_status",
    ])
  })

  it("holds only real daemon tools, each of them a read the host itself declares", () => {
    for (const name of OPEN_HOST_READS) {
      expect(DAEMON_TOOL_NAMES as readonly string[], name).toContain(name)
      expect(READ_ONLY_NATIVE_TOOLS, `${name} is not in the host's own read list`).toContain(name)
    }
  })

  it("is not in the closed set", () => {
    for (const name of OPEN_HOST_READS) expect(closedHostReason(name), name).toBeUndefined()
  })

  it("forces the route's app on exactly the data plane reads it holds", () => {
    expect([...OWNER_DATA_PLANE_TOOLS].sort()).toEqual(["app_data_list", "app_data_read", "app_state_get", "app_state_list"])
    for (const name of OWNER_DATA_PLANE_TOOLS) expect(OPEN_HOST_READS).toContain(name)
  })
})

describe("the closed set", () => {
  it("gives a reason to every entry, and lists no name twice", () => {
    const seen = new Set<string>()
    for (const entry of CLOSED_HOST_TOOLS) {
      expect(entry.reason.length, entry.tool).toBeGreaterThan(10)
      expect(seen.has(entry.tool), `${entry.tool} is listed twice`).toBe(false)
      seen.add(entry.tool)
    }
    expect(seen.size).toBeGreaterThan(200)
  })

  it("leaves no host read unclassified: each is open, closed by rule 8, or not opened yet, and in exactly one", () => {
    const notClassified = new Set(NOT_OPENED_YET.map(e => e.tool))
    for (const name of READ_ONLY_NATIVE_TOOLS) {
      const where = [OPEN_HOST_READS.includes(name), closedHostReason(name) !== undefined, notClassified.has(name)].filter(Boolean).length
      expect(where, `${name}: classify it by hand in closed-set.ts (open, rule 8, or not opened yet)`).toBe(1)
    }
  })

  it("keeps the closed set to rule 8: what is merely not opened yet is a separate group, with its own reason", () => {
    for (const entry of NOT_OPENED_YET) {
      expect(entry.reason, entry.tool).toBe("not opened yet")
      expect(closedHostReason(entry.tool), entry.tool).toBeUndefined()
    }
    const notOpened = NOT_OPENED_YET.map(e => e.tool)
    for (const name of ["conversation_read", "session_evidence", "session_usage", "session_context_status", "session_capabilities", "session_queue_list", "agent_sessions_list", "cron_get"]) expect(notOpened, name).toContain(name)
    // takes no id and lists every session of the host: nothing ties it to the route's app
    expect(notOpened).toContain("app_session_tree")
    // the reads the screens use are not closed by rule 8
    for (const name of ["session_list", "task_list", "app_list", "usage_rollup", "cron_list"]) expect(closedHostReason(name), name).toBeUndefined()
  })

  it("opens the reads of one run or session only through `OWN_APP_READS`, and every one of them is open", () => {
    for (const name of Object.keys(OWN_APP_READS)) expect(OPEN_HOST_READS, name).toContain(name)
  })

  it("lists the allowed arguments of every list read it opens, in the same file", () => {
    for (const name of ["app_list", "app_catalog", "workflow_list", "routine_list", "cron_list", "task_list", "activities_list", "session_list", "catalog_provider_models", "user_preset_list", "usage_rollup"]) {
      expect(OPEN_HOST_READS, name).toContain(name)
      expect(OPEN_READ_ARGS[name], name).toBeDefined()
    }
    for (const name of Object.keys(OPEN_READ_ARGS)) expect(OPEN_HOST_READS, name).toContain(name)
  })

  it.each<[string, Record<string, unknown>, boolean]>([
    ["session_list", {}, false],
    ["session_list", { kind: "agent-cli", limit: 5 }, false],
    ["session_list", { full: true }, false],
    ["session_list", { kind: "command" }, true],
    ["session_list", { kind: "terminal" }, true],
    ["session_list", { kind: "external" }, true],
    ["session_list", { kind: "all", fields: ["id"], cwd: "/w", excludeKinds: "command" }, false],
    ["app_list", { limit: 5, cursor: "c", fields: ["appId"] }, false],
    ["app_catalog", { limit: 5, fields: ["appId"] }, false],
    ["catalog_provider_models", { endpoint: "openai", full: true }, false],
    ["workflow_list", { fields: ["runId"] }, false],
    ["host_load", { detail: "summary" }, false],
    ["host_load", { detail: "full" }, true],
    ["host_load", { fresh: true }, true],
    ["app_data_read", { appId: "a", path: "x.json" }, false],
    ["app_data_read", { appId: "a", path: "x.json", raw: true }, true],
    ["tool_help", { name: "x", topic: "y" }, false],
    ["session_list", { includeCommands: true }, true],
    ["session_list", { includeExternal: true }, true],
    ["session_list", { stats: true }, true],
    ["session_list", { compact: false }, true],
    ["app_list", { full: true }, false],
    ["app_list", { appId: "x" }, true],
    ["app_catalog", { refresh: true }, true],
    ["usage_rollup", { window: "7d", groupBy: ["model"] }, false],
    ["usage_rollup", { window: "7d" }, true],
    ["usage_rollup", { window: "7d", groupBy: ["profile", "model"] }, true],
    ["usage_rollup", { window: "7d", groupBy: ["model"], probe: true }, true],
    ["usage_rollup", { window: "7d", groupBy: ["model"], githubEgress: true }, true],
    ["usage_rollup", { window: "7d", groupBy: ["model"], profileRef: "p" }, true],
    ["user_preset_list", {}, false],
    ["user_preset_list", { includeRecent: true }, true],
    ["cron_list", { limit: 10, cursor: "c" }, false],
    ["cron_list", { command: "x" }, true],
    ["task_list", { boardId: "b", includeClosed: true }, false],
    ["daemon_health", { appPageCalls: true }, false],
    ["daemon_health", { anything: 1 }, true],
  ])("arguments of %s %j are refused: %s", (tool, args, refused) => {
    expect(hostReadArgsProblem(tool, args) !== undefined).toBe(refused)
  })

  it("pins `fields` to the compact columns, and narrows session_list to agent sessions in the three cases", () => {
    expect(hostReadArgs("app_list", { fields: ["appId"] })).toEqual({ fields: ["appId"], compact: true })
    expect(hostReadArgs("session_list", {})).toEqual({ kind: "agent-cli" })
    expect(hostReadArgs("session_list", { kind: "all" })).toEqual({ kind: "agent-cli" })
    expect(hostReadArgs("session_list", { kind: "agent-cli", fields: ["id", "command"] })).toEqual({ kind: "agent-cli", fields: ["id", "command"], compact: true })
  })

  it("gives every open read an explicit list of arguments", () => {
    for (const name of OPEN_HOST_READS) expect(OPEN_READ_ARGS[name], name).toBeDefined()
  })

  it("drops `full` so the compact answer is served, and nothing else", () => {
    expect(hostReadArgs("session_list", { full: true, limit: 5 })).toEqual({ limit: 5, kind: "agent-cli" })
    expect(hostReadArgs("app_list", { full: false })).toEqual({})
    expect(hostReadArgs("catalog_provider_models", { full: true, endpoint: "openai" })).toEqual({ full: true, endpoint: "openai" })
    const untouched = { x: 1 }
    expect(hostReadArgs("not_an_open_read", untouched)).toBe(untouched)
  })

  it.each([
    ["accounts and credentials", ["auth_profile_list", "account_slots_list", "telegram_bot_token_status", "join_token_list", "auth_profile_create"]],
    ["devices and pairing", ["device_list", "pair_list", "device_revoke", "pair_confirm"]],
    ["tunnels", ["tunnel_list", "tunnel_status", "tunnel_create", "remote_status"]],
    ["host config", ["config_get", "config_set", "tool_modes_set"]],
    ["host files and directories", ["file_read", "file_write", "directory_list", "app_external_read", "file_info"]],
    ["terminals and command output", ["terminal_output", "terminal_start", "command_execute", "command_log_tail"]],
    ["imported MCP server lists and status", ["mcp_imported_list", "mcp_imported_status", "mcp_discovered_list", "mcp_imported_tool_list"]],
    ["approvals", ["approval_get", "approval_request", "permissions_respond", "permissions_list"]],
    ["spending, starting, installing, updating, removing", ["agent_start", "app_run", "app_install", "app_resync", "app_uninstall", "app_updates", "workflow_start"]],
  ])("holds %s", (_label, names) => {
    for (const name of names) expect(closedHostReason(name), name).toBeDefined()
  })

  it("has the host's own tools that open nothing by name: an unknown name is not closed here, and is no open read either", () => {
    expect(closedHostReason("some_future_tool")).toBeUndefined()
    expect(OPEN_HOST_READS).not.toContain("some_future_tool")
  })
})
