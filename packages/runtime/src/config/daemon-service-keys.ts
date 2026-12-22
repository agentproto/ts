/** How the daemon process is run and identified: the `daemon.label`,
 *  `daemon.env` and `daemon.authToken` keys. */
import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

export interface DaemonServiceConfig {
  /** Server label sent in tunnel hello frames. */
  label?: string
  /** Extra environment variables for the daemon process, written into the
   *  launchd service definition by `daemon install|start|restart` (macOS).
   *  `PATH` and `HOME` are ignored: the service manages them. */
  env?: Record<string, string>
  /** Bearer token gating the gateway at boot (`AuthOptions` with
   *  `mode: "bearer"`). Unlike `remote_enable`'s ephemeral quick-tunnel
   *  token, this one lives in config.json and survives daemon restarts.
   *  Set via `agentproto config set daemon.authToken <token>` (e.g.
   *  `$(openssl rand -hex 32)`). Unset ⇒ the gateway boots with
   *  `mode: "none"` — fully open on loopback, same as today. */
  authToken?: string
}

export const DAEMON_SERVICE_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "daemon.label",
    schema: z.string(),
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Server label",
    help: "Label sent in tunnel hello frames.",
  },
  {
    path: "daemon.env",
    schema: z.record(z.string(), z.string()),
    apply: "restart",
    secret: true,
    writable: false,
    section: "daemon",
    label: "Service environment",
    help: "Extra environment variables for the daemon process, written into the launchd service definition by `agentproto daemon install`, `start` and `restart` (macOS only). PATH and HOME are ignored. Owner-only: a variable such as NODE_OPTIONS runs code in the daemon.",
  },
  {
    path: "daemon.authToken",
    schema: z.string(),
    apply: "restart",
    secret: true,
    writable: false,
    section: "daemon",
    label: "Auth token",
    help: "Bearer token gating the gateway at boot. Unset ⇒ mode \"none\" (open on loopback). Set via the CLI, never through config_set.",
  },
]
