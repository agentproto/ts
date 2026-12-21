/**
 * Chrome selection for OS-confined adapter spawns.
 *
 * A macOS Seatbelt profile denies mach-lookup to the WindowServer, so the
 * system Chrome bundle (`/Applications/Google Chrome.app`) aborts in
 * `TransformProcessType` -> `_RegisterApplication` about 0.2 s after launch
 * and macOS shows the operator a "Google Chrome quit unexpectedly" dialog
 * for every confined session that tries it. `chrome-headless-shell` has no
 * such registration path and is already what `@agentproto/plugin-local-browser`
 * downloads to `~/.agentproto/chrome-headless-shell`.
 *
 * Export that binary to the spawned agent's environment (when it exists and
 * the spawn is actually confined by Seatbelt) so tools that look for Chrome
 * — Puppeteer, Playwright, chrome-launcher, our own browser plugin — pick the
 * headless shell instead of the system bundle. The shell's directory also
 * rides along as a read grant, since `~/.agentproto` sits under the denied
 * home subtree in a confined spawn.
 *
 * The lookup mirrors `@agentproto/plugin-local-browser`'s `findHeadlessShell`
 * (`@puppeteer/browsers` layout:
 * `chrome-headless-shell/<cache>-<build>/chrome-headless-shell-<archive>/chrome-headless-shell[.exe]`).
 * It is duplicated here rather than imported: the harness is the low-level
 * spawn layer and must not depend on the browser plugin.
 */

import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"

/** Env vars the common Chrome drivers honor for an executable override. */
export const SANDBOX_CHROME_PATH_ENV_VARS = [
  "AGENTPROTO_CHROME_PATH",
  "CHROME_PATH",
  "PUPPETEER_EXECUTABLE_PATH",
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
] as const

/** Where `chrome-headless-shell` downloads live (same as the browser plugin). */
export const DEFAULT_CHROME_HEADLESS_SHELL_DIR = (home: string = homedir()): string =>
  join(home, ".agentproto", "chrome-headless-shell")

export interface FindSandboxChromeHeadlessShellOptions {
  platform?: NodeJS.Platform
  arch?: string
  /** Home used when `dir` is omitted. */
  home?: string
  /** Root download dir, default `~/.agentproto/chrome-headless-shell`. */
  dir?: string
  /** Injected for tests. */
  exists?: (path: string) => boolean
  /** Injected for tests: list a directory's entries (`[]` when missing). */
  readdir?: (path: string) => string[]
}

function headlessShellPlatform(
  platform: NodeJS.Platform,
  arch: string,
): { cache: string; archive: string } | null {
  if (platform === "darwin") {
    return arch === "arm64"
      ? { cache: "mac_arm", archive: "mac-arm64" }
      : { cache: "mac", archive: "mac-x64" }
  }
  if (platform === "linux") return { cache: "linux", archive: "linux64" }
  if (platform === "win32") {
    return arch === "ia32"
      ? { cache: "win32", archive: "win32" }
      : { cache: "win64", archive: "win64" }
  }
  return null
}

function compareBuildDirs(a: string, b: string): number {
  const va = (a.split("-").pop() ?? "").split(".").map(Number)
  const vb = (b.split("-").pop() ?? "").split(".").map(Number)
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (va[i] ?? 0) - (vb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

function defaultReaddir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/**
 * Newest already-downloaded `chrome-headless-shell` under `dir`, or null when
 * none is installed. Never downloads anything: a spawn must not block on a
 * network fetch.
 */
export function findSandboxChromeHeadlessShell(
  opts: FindSandboxChromeHeadlessShellOptions = {},
): string | null {
  const platform = opts.platform ?? process.platform
  const plat = headlessShellPlatform(platform, opts.arch ?? process.arch)
  if (!plat) return null
  const exists = opts.exists ?? existsSync
  const readdir = opts.readdir ?? defaultReaddir
  const dir = opts.dir ?? DEFAULT_CHROME_HEADLESS_SHELL_DIR(opts.home ?? homedir())
  const root = join(dir, "chrome-headless-shell")
  const builds = readdir(root)
    .filter(d => d.startsWith(`${plat.cache}-`))
    .sort(compareBuildDirs)
    .reverse()
  const exe = platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell"
  for (const build of builds) {
    const candidate = join(root, build, `chrome-headless-shell-${plat.archive}`, exe)
    if (exists(candidate)) return candidate
  }
  return null
}

export interface SandboxChromeEnvOptions extends FindSandboxChromeHeadlessShellOptions {
  /** Whether this spawn is actually wrapped by the command sandbox. */
  confined: boolean
  /** Confinement backend id; defaults to the host's resolved backend. */
  backendId?: string | null
  /** Existing child env — a var already set by the operator is never replaced. */
  env?: Readonly<Record<string, string | undefined>>
}

export interface SandboxChromeEnv {
  /** Env vars to merge into the spawned agent's environment. */
  env: Record<string, string>
  /** Read-only paths the confinement must grant for the shell to exec. */
  readPaths: string[]
}

const NO_CHROME: SandboxChromeEnv = { env: {}, readPaths: [] }

/**
 * Chrome env + read grants for a confined spawn. Empty unless ALL hold:
 * the spawn is confined, the host's backend is Seatbelt (macOS), and a
 * `chrome-headless-shell` binary is already installed. A var already present
 * in `env` wins, so an explicit operator override is never replaced.
 */
export function sandboxChromeEnv(opts: SandboxChromeEnvOptions): SandboxChromeEnv {
  if (!opts.confined) return NO_CHROME
  const platform = opts.platform ?? process.platform
  if (platform !== "darwin") return NO_CHROME
  const backendId = opts.backendId === undefined ? resolveCommandSandbox()?.id : opts.backendId
  if (backendId !== "seatbelt") return NO_CHROME
  const shell = findSandboxChromeHeadlessShell(opts)
  if (!shell) return NO_CHROME
  const env: Record<string, string> = {}
  for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
    if (!opts.env?.[name]) env[name] = shell
  }
  return { env, readPaths: [dirname(shell)] }
}
