import { describe, expect, it } from "vitest"

import { READ_ONLY_NATIVE_TOOLS } from "../../../permissions/default-action-declarations.js"
import { DAEMON_TOOL_NAMES } from "../../../tools/daemon-tool-names.generated.js"
import { closedHostReason, CLOSED_HOST_TOOLS, OPEN_HOST_READS, OWNER_DATA_PLANE_TOOLS } from "../closed-set.js"

describe("the host reads that are open to an owner's key", () => {
  // Frozen on purpose: a new host read must be classified by hand, in `closed-set.ts`, after reading what it returns. Adding a name here is that decision.
  it("is exactly this list", () => {
    expect([...OPEN_HOST_READS].sort()).toEqual([
      "adapter_list",
      "adapter_models",
      "app_data_list",
      "app_data_read",
      "app_state_get",
      "app_state_list",
      "catalog_models",
      "daemon_health",
      "harness_capabilities",
      "harness_list",
      "harness_models",
      "harness_preset_list",
      "host_load",
      "tool_help",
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

  it("leaves no host read unclassified: each is open or closed, never both", () => {
    for (const name of READ_ONLY_NATIVE_TOOLS) {
      const open = OPEN_HOST_READS.includes(name)
      const closed = closedHostReason(name) !== undefined
      expect(open !== closed, `${name}: classify it by hand in closed-set.ts (open xor closed)`).toBe(true)
    }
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
