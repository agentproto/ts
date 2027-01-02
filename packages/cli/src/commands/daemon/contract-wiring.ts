/**
 * Real-machine wiring of the daemon contract (`contract.ts`, `autostart.ts`):
 * picks the backend for the host and feeds it the real launchctl, systemctl
 * and schtasks. Kept apart so the contract itself stays testable with fakes.
 */

import { promises as fs } from "node:fs"
import { homedir, platform as osPlatform } from "node:os"
import { readDaemonRegistry } from "@agentproto/runtime"
import { loadConfig } from "@agentproto/runtime/config"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { isPidAlive, registryTokenFor } from "../_daemon-helpers.js"
import { findInstalledAppDir } from "../../app-serve.js"
import { controlCenterAppId } from "../../onboarding/steps/first-run.js"
import { fetchHealth, launchctl, launchdPlistPath, parseLaunchdJobPid, LAUNCHD_LABEL } from "../daemon.js"
import {
  detectLinuxDaemonMode,
  linuxPidfilePath,
  readPidfile,
  SYSTEMD_UNIT_NAME,
  systemctlUser,
} from "./linux.js"
import {
  detectWinDaemonMode,
  readHomeRuntimePid,
  schtasks,
  SCHTASKS_TASK_NAME,
  winStartupScriptPath,
} from "./windows.js"
import {
  launchdBackend,
  runAutostart,
  systemdBackend,
  winBackend,
  type AutostartBackend,
} from "./autostart.js"
import { collectDaemonStatus, type DaemonStatusDocument, hasStopMarker } from "./contract.js"
import type { DaemonEnvStatus } from "./environment.js"
import { resolveDaemonPort } from "../../daemon-target.js"

export function realBackend(platform: NodeJS.Platform = osPlatform()): AutostartBackend | null {
  if (platform === "darwin") {
    return launchdBackend({
      launchctl,
      label: LAUNCHD_LABEL,
      uid: process.getuid?.() ?? 0,
      plistExists: () => fs.access(launchdPlistPath()).then(() => true, () => false),
      parsePid: parseLaunchdJobPid,
    })
  }
  if (platform === "linux") {
    return systemdBackend({
      systemctl: args => systemctlUser(args),
      unit: SYSTEMD_UNIT_NAME,
      usable: async () => (await detectLinuxDaemonMode()) === "systemd",
      pidfileAlive: async () => {
        const pid = await readPidfile(linuxPidfilePath())
        return pid !== null && (await isPidAlive(pid)) ? pid : null
      },
    })
  }
  if (platform === "win32") {
    return winBackend({
      schtasks,
      taskName: SCHTASKS_TASK_NAME,
      taskMode: async () => (await detectWinDaemonMode()) === "schtasks",
      startupInstalled: () => fs.access(winStartupScriptPath(homedir())).then(() => true, () => false),
    })
  }
  return null
}

export async function runDaemonAutostart(args: readonly string[]): Promise<number> {
  const backend = realBackend()
  if (!backend) {
    process.stderr.write(`agentproto daemon autostart: ${osPlatform()} is not supported.\n`)
    return 2
  }
  return runAutostart(args, backend)
}

async function daemonEndpoint(): Promise<{ port: number; bind: string }> {
  const cfg = await loadConfig()
  let port = cfg.daemon?.port ?? 18790
  try {
    port = resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
  } catch {
    /* invalid env override: fall back to config/default for the probe */
  }
  return { port, bind: cfg.daemon?.bind ?? "127.0.0.1" }
}

/** Older daemons, unavailable credentials and malformed responses leave the
 *  field absent. Send the credential only to the same local registry target. */
export async function fetchDaemonEnvStatus(
  url: string,
  findToken = registryTokenFor,
  doFetch = fetch,
): Promise<DaemonEnvStatus | undefined> {
  try {
    const token = await findToken(url)
    if (!token) return undefined
    const response = await doFetch(`${url}/daemon/env-status`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(800),
    })
    if (!response.ok) return undefined
    const { applied, stale } = await response.json() as Partial<DaemonEnvStatus>
    const isNameList = (names: unknown): names is string[] =>
      Array.isArray(names) && names.every(name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    if (isNameList(applied) && isNameList(stale)) return { applied, stale }
  } catch {
    // Best effort, like the health probe.
  }
  return undefined
}

/** What the daemon itself reports of its own environment: how many secret-looking variables it holds, by name, and the agent env filter's mode. */
export async function fetchDaemonAgentEnv(
  url: string,
  findToken = registryTokenFor,
  doFetch: typeof fetch = fetch,
): Promise<{ mode: "on" | "observe" | "off"; forced?: boolean; count: number; names: string[] } | undefined> {
  try {
    const token = await findToken(url)
    if (!token) return undefined
    const response = await doFetch(`${url}/daemon/env-status`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(800),
    })
    if (!response.ok) return undefined
    const { agentEnv } = (await response.json()) as {
      agentEnv?: { mode?: unknown; forced?: unknown; count?: unknown; names?: unknown }
    }
    const isName = (name: unknown): name is string => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    const mode = agentEnv?.mode
    const count = agentEnv?.count
    const names = agentEnv?.names
    if (
      agentEnv && (mode === "on" || mode === "observe" || mode === "off") &&
      typeof count === "number" && Number.isInteger(count) && count >= 0 &&
      Array.isArray(names) && names.every(isName) && count === names.length &&
      (agentEnv.forced === undefined || typeof agentEnv.forced === "boolean")
    ) {
      return {
        mode,
        ...(typeof agentEnv.forced === "boolean" ? { forced: agentEnv.forced } : {}),
        count,
        names,
      }
    }
  } catch {
    // Best effort, like the health probe.
  }
  return undefined
}

export function daemonEnvStatusLine(status: DaemonEnvStatus | undefined, platform = process.platform): string {
  const command = platform === "win32"
    ? "Run `agentproto daemon install`, then `agentproto daemon restart`."
    : "Run `agentproto daemon restart`."
  return status?.stale.length
    ? `  daemon.env needs a restart for: ${status.stale.join(", ")}. ${command}\n`
    : ""
}

export async function printStaleDaemonEnv(): Promise<void> {
  const running = await fetchHealth()
  const line = daemonEnvStatusLine(running ? await fetchDaemonEnvStatus(running.url) : undefined)
  if (line) process.stdout.write(line)
}

/** `daemon status --json`: always exit 0 once the document is printed; the state is in the document. */
export async function runDaemonStatusJson(): Promise<number> {
  const backend = realBackend()
  const platform = osPlatform()
  const doc: DaemonStatusDocument = await collectDaemonStatus({
    platform,
    config: daemonEndpoint,
    health: async () => {
      const h = await fetchHealth()
      return h ? { version: h.version, pid: h.pid } : null
    },
    daemonEnv: fetchDaemonEnvStatus,
    probeService: async () =>
      backend
        ? backend.probe()
        : { manager: "none", installed: false, managerPid: null, autostart: null },
    runtimePid: async () => {
      // The central registry (`<home>/daemons/<port>.json`) holds the pid of a
      // daemon whatever its workspace; `runtime.json` sits in the workspace.
      const { port } = await daemonEndpoint()
      const entry = (await readDaemonRegistry().catch(() => [])).find(e => e.meta.port === port)
      return typeof entry?.meta.pid === "number" ? entry.meta.pid : readHomeRuntimePid(homedir())
    },
    isAlive: pid => {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM"
      }
    },
    stoppedByUser: () => hasStopMarker(agentprotoHome()),
    uiAppId: () => controlCenterAppId(id => findInstalledAppDir(id) !== undefined),
    cli: {
      node: process.execPath,
      entry: process.argv[1] ?? null,
      version: typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev",
    },
  })
  process.stdout.write(JSON.stringify(doc, null, 2) + "\n")
  return 0
}
