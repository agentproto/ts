import type { AgentprotoConfig } from "@agentproto/runtime/config"

export function resolveServeDaemonConfig(cfg: AgentprotoConfig, explicitProfile?: string): NonNullable<AgentprotoConfig["daemon"]> {
  const name = explicitProfile ?? cfg.activeProfile
  return { ...cfg.daemon, ...(name ? cfg.profiles?.[name]?.daemon : undefined) }
}

export function daemonServiceEnv(cfg: AgentprotoConfig): Record<string, string> {
  return filterDaemonEnv(cfg.daemon?.env)
}

/** The config file can be edited by hand. Keep only valid names and string
 * values, and leave the launcher in charge of PATH and HOME. */
export function filterDaemonEnv(env?: Record<string, string>, platform = process.platform): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(
      ([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^(PATH|HOME)$/.test(platform === "win32" ? name.toUpperCase() : name) && typeof value === "string",
    ),
  )
}

export function previewDaemonEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(env).map(name => [name, "[redacted]"]))
}

export function applyServeEnv(cfg: AgentprotoConfig): void {
  for (const [name, value] of Object.entries(daemonServiceEnv(cfg))) {
    if (!Object.hasOwn(process.env, name)) process.env[name] = value
  }
}

export interface DaemonEnvStatus {
  applied: string[]
  stale: string[]
}

export function compareDaemonEnv(cfg: AgentprotoConfig, env: NodeJS.ProcessEnv): DaemonEnvStatus {
  const configured = daemonServiceEnv(cfg)
  const status: DaemonEnvStatus = { applied: [], stale: [] }
  for (const name of Object.keys(configured).sort()) {
    const group = env[name] === configured[name] ? status.applied : status.stale
    group.push(name)
  }
  return status
}
