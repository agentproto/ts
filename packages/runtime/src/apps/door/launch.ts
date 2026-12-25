/** What changes in the start of an app's session: where its daemon mount points, and what of this machine stays open to it. */

import { appProcessEnv, isOnThisMachine, localServiceSettings } from "@agentproto/command-sandbox"
import { SESSION_TOKEN_FILE_ENV } from "../../sessions/token-file/shape.js"
import { targetsDaemonGateway } from "../../spawn/session-spawn/mcp-mounts.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { Access } from "./access.js"

export type StartOptions = Parameters<NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>["startSession"]>[0]
type Mount = NonNullable<StartOptions["mcpServers"]>[number]

/** The lists a daemon mount carries in its address; the session cannot change them any more. */
export interface MountLists {
  denyTools?: ReadonlySet<string>
  allowTools?: ReadonlySet<string>
}

export interface PlannedMounts {
  /** The session's daemon mount, when it has one. */
  daemon?: { name: string; lists: MountLists }
  /** The mounts that stay as they are. */
  kept: Mount[]
  /** The names of the mounts served on this machine, which the session cannot reach. */
  dropped: string[]
}

const urlOf = (value: string): URL | undefined => {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const listOf = (url: URL, param: string): ReadonlySet<string> | undefined => {
  const raw = url.searchParams.get(param)
  return raw === null ? undefined : new Set(raw.split(",").map(s => s.trim()).filter(Boolean))
}

export function planMounts(mounts: readonly Mount[] | undefined, daemonMcpUrl: string): PlannedMounts {
  const plan: PlannedMounts = { kept: [], dropped: [] }
  for (const mount of mounts ?? []) {
    const url = typeof mount.ref === "string" && mount.transport !== "stdio" ? urlOf(mount.ref) : undefined
    if (url === undefined || !isOnThisMachine(url)) {
      plan.kept.push(mount)
      continue
    }
    if (plan.daemon === undefined && targetsDaemonGateway(mount.ref as string, daemonMcpUrl)) {
      const denyTools = listOf(url, "denyTools")
      const allowTools = listOf(url, "allowTools")
      plan.daemon = { name: mount.name, lists: { ...(denyTools ? { denyTools } : {}), ...(allowTools ? { allowTools } : {}) } }
    } else {
      plan.dropped.push(mount.name)
    }
  }
  return plan
}

/**
 * The names of the settings that send the harness to a program of this machine (its model, a proxy): those given for this start, and
 * those of the short list an app's process inherits and it does not replace. Never a value. The harness looks again at the environment
 * it really gives: it alone refuses an inherited address of the session's provider, once the access is open, which is then closed again.
 */
export function localServices(opts: StartOptions, inherited: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = localServiceSettings({ ...appProcessEnv(inherited), ...opts.env })
  const look = (value: unknown, name: string): void => {
    if (typeof value === "string") {
      const url = /^(https?|wss?|socks\w*):\/\//i.test(value) ? urlOf(value) : undefined
      if (url !== undefined && isOnThisMachine(url)) found.push(name)
    } else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) look(inner, key)
    }
  }
  look(opts.env, "env")
  look(opts.auth, "auth")
  look(opts.options, "options")
  return [...new Set(found)]
}

/** The start options with the machine closed, but for `access` when the session has a daemon mount. */
export function closedStart(opts: StartOptions, plan: PlannedMounts, access: Access | undefined): StartOptions {
  // The session token opens the daemon's usual port only, which is closed: it is not handed over.
  const { [SESSION_TOKEN_FILE_ENV]: _file, ...env } = opts.env ?? {}
  const daemon: Mount[] =
    plan.daemon && access
      ? [{ name: plan.daemon.name, transport: "http", ref: `http://127.0.0.1:${access.port}/mcp`, headers: { authorization: `Bearer ${access.secret}` } }]
      : []
  return {
    ...opts,
    env,
    mcpServers: [...daemon, ...plan.kept],
    fsZones: { ...opts.fsZones!, localPorts: access ? [access.port] : [] },
  }
}
