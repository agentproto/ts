/**
 * `AgentCliDefinition.userProgram`: which copy of a wrapped CLI a session
 * runs. A wrapper ships its own copy; a session on the CLI's own stored login
 * runs the one the user installed and signed in to. That one is never replaced
 * by the shipped copy without saying so: missing or too old refuses the start.
 */
import { execFile } from "node:child_process"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { RuntimeConfigError } from "./manifest/compose.js"
import type { AgentCliProgram, AgentCliUserProgram } from "./types.js"
import { windowsBatchShellOption } from "./win32-spawn.js"

const VERSION_TIMEOUT_MS = 15_000
/** All `--version` needs: the program is asked before it is chosen, and gets no credential. */
const PROBE_ENV = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR"]

export interface UserProgramHost {
  home?: string
  platform?: NodeJS.Platform
  /** The install directories that hold for every CLI, beyond PATH. */
  systemDirs?: readonly string[]
}

interface Probed {
  path: string
  version?: string
  /** Why it has no version. */
  failure?: string
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** The install directories searched under `$HOME`, relative to it. */
const homeDirs = (program: AgentCliUserProgram, win32: boolean): string[] => [
  ...(program.homeDirs ?? []),
  // The prefix agentproto's own installer gives npm (`scripts/bootstrap/install.sh`).
  win32 ? ".agentproto/npm" : ".agentproto/npm/bin",
]

/**
 * PATH first, then the usual install places: a daemon started by systemd or
 * launchd has a short PATH. A project's `node_modules/.bin` is not an install.
 */
function candidates(program: AgentCliUserProgram, env: Record<string, string>, host: UserProgramHost): string[] {
  const home = host.home ?? homedir()
  const win32 = (host.platform ?? process.platform) === "win32"
  const names = win32 ? [`${program.bin}.exe`, `${program.bin}.cmd`] : [program.bin]
  const dirs = [
    ...(env.PATH ?? env.Path ?? "").split(delimiter).filter(d => isAbsolute(d) && !d.split(/[\\/]/).includes("node_modules")),
    ...homeDirs(program, win32).map(d => join(home, d)),
    ...(host.systemDirs ?? (win32 ? [join(home, "AppData", "Roaming", "npm")] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"])),
  ]
  return [...new Set(dirs.flatMap(dir => names.map(name => join(dir, name))))].filter(isFile)
}

function probe(path: string, env: Record<string, string>, platform?: NodeJS.Platform): Promise<Probed> {
  const probeEnv = Object.fromEntries(PROBE_ENV.flatMap(name => (env[name] === undefined ? [] : [[name, env[name]]])))
  return new Promise(resolve => {
    const shell = windowsBatchShellOption(path, platform ? { platform } : undefined)
    execFile(
      "shell" in shell ? `"${path}"` : path,
      ["--version"],
      { env: probeEnv, timeout: VERSION_TIMEOUT_MS, windowsHide: true, ...shell },
      (err, stdout) => {
        const version = /\d+\.\d+\.\d+/.exec(String(stdout))?.[0]
        if (version) return resolve({ path, version })
        const code = (err as NodeJS.ErrnoException | null)?.code
        resolve({ path, failure: err ? String(code ?? "it did not finish") : "it printed no version" })
      },
    )
  })
}

function atLeast(version: string, minimum: string): boolean {
  const [a, b] = [version, minimum].map(v => v.split(".").map(Number))
  for (let i = 0; i < 3; i++) {
    if (a![i] !== b![i]) return a![i]! > b![i]!
  }
  return true
}

const refuse = (message: string): RuntimeConfigError =>
  new RuntimeConfigError("user_program_unavailable", "userProgram", message)

/** The program the operator named through `program.env`: used as is, once its version passes. */
export async function operatorProgram(
  program: AgentCliUserProgram,
  path: string,
  env: Record<string, string>,
): Promise<AgentCliProgram> {
  const unset = `unset ${program.env} and restart agentproto`
  // A relative path would be checked from the daemon's directory and run from the session's.
  if (/[\\/]/.test(path) && !isAbsolute(path)) {
    throw refuse(`${program.env} is the relative path ${path}. Set it to an absolute path, or ${unset}.`)
  }
  const found = await probe(path, env)
  if (!found.version) {
    throw refuse(
      `${program.env} points to ${path}, which did not report a version (\`${path} --version\`: ${found.failure}). ` +
        `Point it to a working ${program.label}, or ${unset}.`,
    )
  }
  if (!atLeast(found.version, program.minVersion)) {
    throw refuse(
      `${program.env} points to ${path}, which is ${program.label} ${found.version}: ${program.minVersion} or newer is needed. ` +
        `Run \`${path} update\`, or ${unset}.`,
    )
  }
  return { source: "operator", path, version: found.version }
}

/** The first installed program recent enough. Refuses the start when there is none. */
export async function installedProgram(
  program: AgentCliUserProgram,
  env: Record<string, string>,
  host: UserProgramHost = {},
): Promise<AgentCliProgram> {
  const probed: Probed[] = []
  for (const path of candidates(program, env, host)) {
    const found = await probe(path, env, host.platform)
    if (found.version && atLeast(found.version, program.minVersion)) {
      return { source: "user", path, version: found.version }
    }
    probed.push(found)
  }
  const why = `This session uses your own ${program.label} login, so it runs the \`${program.bin}\` program installed on this machine`
  const win32 = (host.platform ?? process.platform) === "win32"
  const install = win32 ? program.install.win32 : program.install.posix
  const old = probed.find(p => p.version)
  if (old) {
    throw refuse(
      `${program.label} ${old.version} at ${old.path} is too old. ${why}, and ${program.minVersion} or newer is needed. ` +
        `Run \`${program.update}\`, then start the session again.`,
    )
  }
  const broken = probed[0]
  if (broken) {
    throw refuse(
      `${program.label} at ${broken.path} did not report a version (\`--version\`: ${broken.failure}). ${why}. ` +
        `Reinstall it with \`${install}\`, then start the session again.`,
    )
  }
  const places = homeDirs(program, win32).map(d => `~/${d}`).join(", ")
  throw refuse(
    `${program.label} is not installed. ${why}, and none was found on PATH or in ${places}. ` +
      `Install it with \`${install}\`, run \`${program.bin}\` once to sign in, then start the session again.`,
  )
}
