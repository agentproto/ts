/**
 * Refusals for tool names that the `app_tool_call` gateway must never forward
 * to any daemon-level dispatcher, whatever surface (app UI route, MCP verb,
 * builtin panel, direct caller) reached it.
 */
export function appToolCallRefusal(tool: string): string | undefined {
  // `app_link_mint` is privileged (mints a scoped token — app-link-token.ts)
  // and must NEVER be reachable through this gateway at all, scoped or not:
  // `defineApp` already refuses to let an app put it in `ui.tools`, but a
  // builtin panel's allowlist isn't app-validated, so this is the
  // actual fail-closed enforcement.
  if (tool === "app_link_mint") {
    return `app_tool_call: "app_link_mint" is a privileged daemon action, never reachable via app_tool_call.`
  }
  // An install on the host's own initiative is never started from an app's page: it must go
  // through `app_install`, which asks the user to confirm.
  if (tool === "app_provision") {
    return `app_tool_call: "app_provision" runs on the host's own initiative; use app_install.`
  }
  // Defense in depth: `app_tool_call` is a gateway meta-tool, never a real
  // inner tool. The app UI route refuses a nested meta-call while unwrapping
  // it; refusing it here as well keeps every gateway surface (MCP verb,
  // builtin panels, direct callers) from forwarding one to the daemon-level
  // dispatcher, even if an app list includes the meta-tool name.
  if (tool === "app_tool_call") {
    return `app_tool_call: nested "app_tool_call" meta-calls are refused.`
  }
  return undefined
}
