import type { AppExposedToolAccess } from "@agentproto/app"

/** A surface a native tool deliberately does not have. */
export type NativeToolSurface = "mcp" | "rest" | "cli"

export interface NativeToolDeclaration {
  /** The MCP tool name, as registered by the daemon. */
  readonly name: string
  /**
   * Same meaning as an app's `exposes.tools[].access` (AIP-53). `approve`: a person is asked on every call, on every entry
   * (`/mcp`, `POST /tools`, `agentproto call`, a cron job, a workflow step), and the approval binds the call's arguments.
   * Observed only until the daemon runs with `AGENTPROTO_NATIVE_APPROVALS=enforce` (`approvals/native-approval/mode.ts`).
   */
  readonly access: AppExposedToolAccess
  /** Surfaces this tool will not have, each with the reason why. */
  readonly exceptions?: Partial<Record<NativeToolSurface, string>>
}

/**
 * One declaration per native tool, the single place its exposure is stated.
 * A tool without one is listed in `frozen-undeclared.json` until it gets one.
 * To declare a tool: add it here, then delete its name from that list.
 */
export const NATIVE_TOOL_DECLARATIONS: readonly NativeToolDeclaration[] = [
  { name: "app_modules", access: "read" },
  // `write` is the widest class a role can reach: the entry a role names keeps its own class and its own checks.
  { name: "app_module_call", access: "write" },
  { name: "app_install_plan", access: "read" },
  // Reachable through `app_tool_call` on purpose: the App Store panel installs through it, and the single-use
  // token the daemon issues for the plan it computed plays the part of the confirmation `app_install` asks for.
  { name: "app_install_plan_apply", access: "write" },
  { name: "app_provision", access: "write" },
  { name: "app_setup_run", access: "write" },
  { name: "app_setup_status", access: "read" },
  { name: "batch_cancel", access: "write" },
  { name: "batch_list", access: "read" },
  { name: "batch_results", access: "read" },
  { name: "batch_status", access: "read" },
  { name: "batch_submit", access: "write" },
  { name: "memory_recall", access: "read" },
  // Renders a page the caller may already read (or a public URL) and writes the
  // PNG/PDF into the caller's working directory: a write, on the caller's own
  // session paths only (render/page-render.ts).
  { name: "page_render", access: "write" },
  // Starting hands out an authorization link and opens a loopback listener; the person approves on the service's own page.
  { name: "mcp_login_start", access: "write" },
  { name: "mcp_login_complete", access: "write" },
  { name: "mcp_login_cancel", access: "write" },
  { name: "approval_rules_propose", access: "write" },
  { name: "workflow_definition_get", access: "read" },
  { name: "workflow_definition_list", access: "read" },
  { name: "capabilities_catalog", access: "read" },
  { name: "cron_create", access: "write" },
  { name: "cron_delete", access: "write" },
  { name: "cron_get", access: "read" },
  { name: "cron_list", access: "read" },
  { name: "cron_run", access: "write" },
  { name: "cron_runs", access: "read" },
  { name: "cron_update", access: "write" },
  // Finds what serves a capability (bundles, their servers, related registry skills) without returning any tool definition.
  { name: "capability_discover", access: "read" },
  // Reads one skill of the registry under the same caller filter and confined paths as the served `/mcp` skills extension.
  { name: "skill_get", access: "read" },
  // Sites reach a hosting service through the site provider configured on this
  // machine; the setup tool stores its endpoint and credential (never echoed).
  { name: "list_site_adapters", access: "read" },
  { name: "setup_site_provider", access: "write" },
  // A publish consumes an approval on the package's fingerprint before it
  // reaches the network, and republishing is an action; reading one site and
  // stopping one are the other two verbs.
  { name: "site_publish", access: "write" },
  { name: "site_status", access: "read" },
  { name: "site_stop", access: "write" },
]
