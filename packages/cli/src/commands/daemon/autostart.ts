/**
 * `agentproto daemon autostart on|off`: whether the daemon is launched at
 * logon, and nothing else. It never starts or stops the daemon: turning it off
 * then on leaves the same pid running.
 *
 * - macOS: `launchctl enable|disable gui/<uid>/sh.agentproto`. A *disabled*
 *   job is refused by `launchctl bootstrap`, so `start` and `restart` lift the
 *   flag for the duration of the call and put it back ({@link withLaunchdEnabled}).
 *   `RunAtLoad=false` in the plist would not do: with `KeepAlive.SuccessfulExit`
 *   launchd treats the job as keep-alive and loads it anyway.
 * - Linux (systemd --user): `systemctl --user enable|disable agentproto.service`,
 *   without `--now`. No systemd user session (pidfile fallback): unsupported.
 * - Windows (per-user logon task): `schtasks /Change /ENABLE|/DISABLE`. A
 *   disabled task cannot be `/Run`, so `start` lifts the flag the same way
 *   ({@link withWinTaskEnabled}). The Startup-folder fallback: unsupported.
 */

import type { ServiceProbe } from "./contract.js"

export interface CmdResult {
  code: number
  stdout: string
  stderr: string
}
export type CmdFn = (args: string[]) => Promise<CmdResult>

export interface AutostartBackend {
  /** Service facts, autostart included. */
  probe(): Promise<ServiceProbe>
  /** `ok: false` carries a message to print. */
  set(on: boolean): Promise<{ ok: boolean; message: string }>
  /** Run `fn` with the service loadable even when autostart is off, then restore. */
  withEnabled<T>(fn: () => Promise<T>): Promise<T>
}

const NOT_INSTALLED = "agentproto daemon autostart: the service is not installed. Run `agentproto daemon install` first.\n"

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

/** True/false/null for `"<label>" => disabled|enabled` (or `true|false` on older macOS) in `launchctl print-disabled`. */
export function parseLaunchdDisabled(stdout: string, label: string): boolean | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const m = stdout.match(new RegExp(`"${escaped}"\\s*=>\\s*(\\w+)`))
  if (!m) return null
  const v = m[1]!.toLowerCase()
  if (v === "disabled" || v === "true") return true
  if (v === "enabled" || v === "false") return false
  return null
}

export interface LaunchdBackendDeps {
  launchctl: CmdFn
  label: string
  uid: number
  plistExists: () => Promise<boolean>
  parsePid: (printStdout: string) => number | null
}

export function launchdBackend(d: LaunchdBackendDeps): AutostartBackend {
  const domain = `gui/${d.uid}`
  const target = `${domain}/${d.label}`
  const disabled = async (): Promise<boolean> => {
    const out = await d.launchctl(["print-disabled", domain])
    return out.code === 0 && parseLaunchdDisabled(out.stdout, d.label) === true
  }
  return {
    async probe() {
      const installed = await d.plistExists()
      const printed = await d.launchctl(["print", target])
      const off = await disabled()
      return {
        manager: "launchd",
        installed,
        managerPid: printed.code === 0 ? d.parsePid(printed.stdout) : null,
        autostart: installed ? !off : null,
      }
    },
    async set(on) {
      if (!(await d.plistExists())) return { ok: false, message: NOT_INSTALLED }
      const out = await d.launchctl([on ? "enable" : "disable", target])
      if (out.code !== 0) {
        return { ok: false, message: `agentproto daemon autostart: launchctl ${on ? "enable" : "disable"} exited ${out.code}\n${out.stderr}` }
      }
      return { ok: true, message: `agentproto daemon: autostart ${on ? "on" : "off"} (the running daemon is untouched)\n` }
    },
    withEnabled: fn => withLaunchdEnabled(d.launchctl, target, disabled, fn),
  }
}

/** Lift a launchd `disable` for the duration of `fn`, then restore it. A
 *  daemon that is not disabled costs one `print-disabled` and nothing else. */
export async function withLaunchdEnabled<T>(
  launchctl: CmdFn,
  target: string,
  isDisabled: () => Promise<boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  if (!(await isDisabled().catch(() => false))) return fn()
  await launchctl(["enable", target])
  try {
    return await fn()
  } finally {
    await launchctl(["disable", target])
  }
}

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

export interface SystemdBackendDeps {
  systemctl: CmdFn
  unit: string
  /** True when a systemd user session answers. */
  usable: () => Promise<boolean>
  pidfileAlive: () => Promise<number | null>
}

export function systemdBackend(d: SystemdBackendDeps): AutostartBackend {
  return {
    async probe() {
      if (!(await d.usable())) {
        return { manager: "pidfile", installed: false, managerPid: await d.pidfileAlive(), autostart: null }
      }
      const show = await d.systemctl(["show", d.unit, "--property=LoadState,MainPID,UnitFileState"])
      const props = new Map<string, string>()
      for (const line of show.stdout.split("\n")) {
        const eq = line.indexOf("=")
        if (eq > 0) props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
      }
      const load = props.get("LoadState") ?? "not-found"
      const installed = load !== "not-found" && load !== "unknown"
      const pid = Number(props.get("MainPID") ?? 0)
      const fileState = props.get("UnitFileState") ?? ""
      return {
        manager: "systemd",
        installed,
        managerPid: pid > 0 ? pid : null,
        autostart: installed ? fileState === "enabled" || fileState === "enabled-runtime" : null,
      }
    },
    async set(on) {
      if (!(await d.usable())) {
        return {
          ok: false,
          message:
            "agentproto daemon autostart: no systemd user session here (pidfile fallback), so there is no logon setting to change.\n",
        }
      }
      const out = await d.systemctl([on ? "enable" : "disable", d.unit])
      if (out.code !== 0) {
        return { ok: false, message: `agentproto daemon autostart: ${out.stderr || `systemctl exited ${out.code}`}\n` }
      }
      return { ok: true, message: `agentproto daemon: autostart ${on ? "on" : "off"} (the running daemon is untouched)\n` }
    },
    // `systemctl start` works on a disabled unit.
    withEnabled: fn => fn(),
  }
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/** `<Settings><Enabled>` of a task's XML. Not the localized `/V` text. */
export function parseWinTaskEnabled(xml: string): boolean | null {
  const text = xml.replace(/\u0000/g, "")
  const settings = text.match(/<Settings>([\s\S]*?)<\/Settings>/i)
  const m = settings?.[1]?.match(/<Enabled>\s*(true|false)\s*<\/Enabled>/i)
  if (!m) return settings ? true : null // an absent element means enabled
  return m[1]!.toLowerCase() === "true"
}

export interface WinBackendDeps {
  schtasks: CmdFn
  taskName: string
  /** `schtasks` task mode, not the Startup-folder fallback. */
  taskMode: () => Promise<boolean>
  startupInstalled: () => Promise<boolean>
}

export function winBackend(d: WinBackendDeps): AutostartBackend {
  const enabled = async (): Promise<boolean | null> => {
    const out = await d.schtasks(["/Query", "/TN", d.taskName, "/XML"])
    return out.code === 0 ? parseWinTaskEnabled(out.stdout) : null
  }
  return {
    async probe() {
      if (!(await d.taskMode())) {
        return { manager: "startup-folder", installed: await d.startupInstalled(), managerPid: null, autostart: null }
      }
      const query = await d.schtasks(["/Query", "/TN", d.taskName])
      const installed = query.code === 0
      return { manager: "task-scheduler", installed, managerPid: null, autostart: installed ? await enabled() : null }
    },
    async set(on) {
      if (!(await d.taskMode())) {
        return {
          ok: false,
          message:
            "agentproto daemon autostart: this install uses the Startup-folder fallback (no scheduled task), which has no on/off switch. Remove the Startup entry with `agentproto daemon uninstall`.\n",
        }
      }
      if ((await d.schtasks(["/Query", "/TN", d.taskName])).code !== 0) return { ok: false, message: NOT_INSTALLED }
      const out = await d.schtasks(["/Change", "/TN", d.taskName, on ? "/ENABLE" : "/DISABLE"])
      if (out.code !== 0) {
        return { ok: false, message: `agentproto daemon autostart: schtasks /Change exited ${out.code}\n` }
      }
      return { ok: true, message: `agentproto daemon: autostart ${on ? "on" : "off"} (the running daemon is untouched)\n` }
    },
    async withEnabled(fn) {
      if (!(await d.taskMode().catch(() => false)) || (await enabled().catch(() => null)) !== false) return fn()
      await d.schtasks(["/Change", "/TN", d.taskName, "/ENABLE"])
      try {
        return await fn()
      } finally {
        await d.schtasks(["/Change", "/TN", d.taskName, "/DISABLE"])
      }
    },
  }
}

export const AUTOSTART_USAGE = "usage: agentproto daemon autostart on|off\n"

export async function runAutostart(
  args: readonly string[],
  backend: AutostartBackend,
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: s => process.stdout.write(s),
    err: s => process.stderr.write(s),
  },
): Promise<number> {
  const word = args[0]
  if (args.length !== 1 || (word !== "on" && word !== "off")) {
    io.err(AUTOSTART_USAGE)
    return 2
  }
  const res = await backend.set(word === "on")
  ;(res.ok ? io.out : io.err)(res.message)
  return res.ok ? 0 : 1
}
