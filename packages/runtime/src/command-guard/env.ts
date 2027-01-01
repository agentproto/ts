/**
 * The env side of the command guard: variable names, mode parsing, and the env
 * for callers that USE the shims already on disk without being able to write
 * them. A lean module on purpose (node built-ins and leaf modules only): the
 * `./app-ui-build` and `./command-guard-env` entries load it, while
 * `command-guard-shim.ts`, which renders the shims, brings in the classifier,
 * the slot lock and the session contract. That file re-exports these names.
 */
import { accessSync, constants, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { GH_PROVENANCE_ENABLE_ENV } from "../config-constants/gh-provenance.js"
import { assembleShimPath, defaultGhShimBaseDir } from "../git/shim-path.js"

/** Env name for the guard mode. The shim reads mode from the host config file
 * in the baked home only (it ignores this env), so session env cannot disable it. */
export const COMMAND_GUARD_MODE_ENV = "AGENTPROTO_COMMAND_GUARD"
/** Env name for the guard home. The shim uses its baked home only (it ignores
 * this env), so session env cannot redirect it to a forged config. */
export const COMMAND_GUARD_HOME_ENV = "AGENTPROTO_COMMAND_GUARD_HOME"
/** A SHORTER ceiling on the wait of the command a caller runs, in seconds: the shim keeps
 *  the smaller of this and the host's `max-wait` file. It can never lengthen a wait, so a
 *  session cannot use it to keep its command waiting past what the host allows. */
export const COMMAND_GUARD_MAX_WAIT_ENV = "AGENTPROTO_COMMAND_GUARD_MAX_WAIT"
/** A SHORTER ceiling, in seconds, on the command an agent session runs itself (env only; the
 *  shim keeps the smaller of this and the host's `top-wait`). */
export const COMMAND_GUARD_TOP_WAIT_ENV = "AGENTPROTO_COMMAND_GUARD_TOP_WAIT"
/** Below the 120 s after which an agent CLI's shell tool commonly gives up. */
export const COMMAND_GUARD_SESSION_TOP_WAIT_SEC = 90
/** Env marker the shim sets for an admitted heavy command: nested calls are not re-judged. */
export const COMMAND_GUARD_ADMITTED_ENV = "AGENTPROTO_COMMAND_GUARD_ADMITTED"
/** Env: who started the command (e.g. a daemon feature), journaled as is. */
export const COMMAND_GUARD_CALLER_ENV = "AGENTPROTO_COMMAND_GUARD_CALLER"
/** The caller of a Claude Desktop session, set by `agentproto hook command-guard`. */
export const COMMAND_GUARD_DESKTOP_CALLER = "desktop"
/** The caller of a terminal the daemon opened (`terminalCommandGuardEnv`). */
export const COMMAND_GUARD_TERMINAL_CALLER = "terminal"
/** Exit code of a refusal: "busy, not run", the meaning `pnpm gate` gives 75. */
export const COMMAND_GUARD_REFUSED_EXIT_CODE = 75
/** Former knob, IGNORED: broad (workspace-wide) heavy commands take their policy from the
 *  host's `broad` file only. A command that could ask for `queue` would lift the refusal. */
export const COMMAND_GUARD_BROAD_ENV = "AGENTPROTO_COMMAND_GUARD_BROAD"
/** Former knob, IGNORED: the shim reads `heavy-packages` from the host config dir only. */
export const COMMAND_GUARD_HEAVY_PACKAGES_ENV = "AGENTPROTO_COMMAND_GUARD_HEAVY_PACKAGES"
export { GH_PROVENANCE_ENABLE_ENV }

/**
 * Folder, under `<agentproto home>/command-guard/`, of the operator's
 * exceptions: one `<sessionId>.json` per session ({@link CommandGuardException}).
 */
export const COMMAND_GUARD_EXCEPTIONS_DIR = "exceptions"

/** Written by `agentproto host guard-exception`, read by the shim. */
export interface CommandGuardException {
  sessionId: string
  /** The session's process as the daemon records it: the exception applies to its descendants only. */
  pid: number
  reason: string
  expiresAt: string
}

export type CommandGuardMode = "off" | "observe" | "active"

/** Parse a mode token; `enforce` is accepted as an alias of `active`. */
export function parseCommandGuardMode(raw: string | undefined): CommandGuardMode | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === "off" || v === "0" || v === "false") return "off"
  if (v === "observe" || v === "observation") return "observe"
  if (v === "active" || v === "enforce" || v === "on" || v === "1") return "active"
  return undefined
}

/**
 * The daemon-side switch: `off` in the daemon's own env removes the shim from
 * the PATH of every session spawned afterwards. Any other value (or none)
 * installs it; the shim then resolves its own mode at each call.
 */
export function commandGuardInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseCommandGuardMode(env[COMMAND_GUARD_MODE_ENV]) !== "off"
}

/**
 * `limitSec`, or the max wait already set for this host (env, then the
 * `max-wait` file) when that one is shorter. The shim keeps the smaller of the
 * env value and the host file, so a caller that sets the variable must not
 * lengthen the file's — it can only ask for less.
 */
export function boundedMaxWaitSec(limitSec: number, env: NodeJS.ProcessEnv = process.env): number {
  const fromFile = (): string => {
    try {
      return readFileSync(join(env[COMMAND_GUARD_HOME_ENV] || agentprotoHome(), "command-guard", "max-wait"), "utf8")
    } catch {
      return ""
    }
  }
  const limit = Math.max(0, Math.floor(limitSec))
  const configured = [env[COMMAND_GUARD_MAX_WAIT_ENV] ?? "", fromFile()].map(v => v.trim()).find(v => /^\d+$/.test(v))
  return configured === undefined ? limit : Math.min(limit, Number(configured))
}

/**
 * `dir` when it holds shims this machine can run, else undefined. The shebang
 * is an absolute node path that a Node upgrade can remove: one dead shim (the
 * `gh` one shares the folder) would make that command fail outright, so every
 * script there is checked.
 */
export function usableShimDir(dir: string = defaultGhShimBaseDir()): string | undefined {
  // The shims are POSIX scripts.
  if (process.platform === "win32") return undefined
  try {
    accessSync(join(dir, "pnpm"), constants.X_OK)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const interpreter = /^#!(.+)/.exec(readFileSync(join(dir, entry.name), "utf8"))?.[1]?.trim()
      if (interpreter) accessSync(interpreter, constants.X_OK)
    }
    return dir
  } catch {
    return undefined
  }
}

/** What a daemon feature tells the guard about the commands it launches. No `maxWaitSec`: the host's own max wait applies. */
export function commandGuardCallerEnv(caller: string, maxWaitSec?: number, env?: NodeJS.ProcessEnv): Record<string, string> {
  return {
    [COMMAND_GUARD_CALLER_ENV]: caller,
    ...(maxWaitSec === undefined ? {} : { [COMMAND_GUARD_MAX_WAIT_ENV]: String(boundedMaxWaitSec(maxWaitSec, env)) }),
    // A daemon started inside an admitted command keeps the marker after that
    // command ended. A slot holder really above is still found by its pid.
    [COMMAND_GUARD_ADMITTED_ENV]: "0",
    // The `gh` shim shares the folder: these callers want the plain `gh`.
    [GH_PROVENANCE_ENABLE_ENV]: "0",
  }
}

/**
 * `env` with the shims already on disk first on PATH, or undefined when the
 * guard is off or no usable shim is installed (the caller then runs unguarded).
 * Unlike `withCommandGuardEnv`, never writes a shim.
 */
export function installedCommandGuardEnv(
  opts: { caller: string; maxWaitSec?: number; shimDir?: string; env?: NodeJS.ProcessEnv },
): NodeJS.ProcessEnv | undefined {
  const env = opts.env ?? process.env
  const shimDir = commandGuardInstalled(env) ? usableShimDir(opts.shimDir) : undefined
  if (!shimDir) return undefined
  return { ...env, PATH: assembleShimPath(shimDir, env.PATH ?? ""), ...commandGuardCallerEnv(opts.caller, opts.maxWaitSec, env) }
}

/**
 * `env` for a terminal the daemon opens, whatever runs in it (a shell or an
 * agent's own TUI): the installed shims first on its PATH. The guard mode is
 * read from the host config file (not the session env), so the host config
 * applies to terminals the same as other callers. Returned as is when the
 * guard is off or not installed.
 */
export function terminalCommandGuardEnv(env: Record<string, string>, shimDir?: string): Record<string, string> {
  const guarded = installedCommandGuardEnv({ caller: COMMAND_GUARD_TERMINAL_CALLER, env, ...(shimDir ? { shimDir } : {}) })
  if (!guarded) return env
  // The bound of an agent session's own command, inherited when the daemon was started from one.
  const { [COMMAND_GUARD_TOP_WAIT_ENV]: _sessionBound, [COMMAND_GUARD_MODE_ENV]: _mode, ...rest } = guarded as Record<string, string>
  return rest
}

/**
 * Drop from `env` what a Claude Desktop shell passes to a daemon started by
 * hand inside it. Those variables describe the desktop session; the daemon
 * would hand them to everything it launches. Only under the desktop signature:
 * a mode set for the daemon itself (`off` included) is a valid setting.
 */
export function dropDesktopCommandGuardEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env[COMMAND_GUARD_CALLER_ENV] !== COMMAND_GUARD_DESKTOP_CALLER) return
  delete env[COMMAND_GUARD_CALLER_ENV]
  delete env[COMMAND_GUARD_TOP_WAIT_ENV]
  delete env[GH_PROVENANCE_ENABLE_ENV]
  if (env[COMMAND_GUARD_MODE_ENV] === "observe") delete env[COMMAND_GUARD_MODE_ENV]
}
