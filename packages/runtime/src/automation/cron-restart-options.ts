import type { RestartAgentSessionOptions } from "../lifecycle/restart-core.js"

/** Options for reviving a dead session from a `prompt-session` cron tick.
 *  Keeps the two revival paths (agent-label and session-id targets) in sync
 *  and threads the daemon's sandbox provider resolver into the restart. */
export function cronRestartOptions(
  resolveSandboxProvider: RestartAgentSessionOptions["resolveSandboxProvider"],
  daemonMcpUrl: string | undefined,
): RestartAgentSessionOptions {
  return {
    forceAgentResume: true,
    automated: true,
    ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
    ...(daemonMcpUrl ? { daemonMcpUrl } : {}),
  }
}
