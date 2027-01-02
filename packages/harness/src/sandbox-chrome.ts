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
 * The launch itself is refused rather than attempted, by the command guard's
 * PATH shims: the spawned session carries {@link CHROME_BLOCKED_ENV}, and the
 * shim of every Chrome name answers with one line naming the tool to call
 * (`page_render`) instead of starting a process that aborts in the sandbox.
 * `all` when the adapter confines its own commands (codex): there even the
 * headless shell dies, so every Chrome driver variable points at the guard's
 * refusing shim of that name, not at the shell.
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

/**
 * Env var the command guard's shims read to refuse Chrome launches instead of
 * starting a process that aborts in the sandbox (`command-guard-shim.ts` in
 * `@agentproto/runtime`, which renders the shims and owns the refusal line):
 *
 * - `app`: the Chrome app bundles cannot start here, the headless shell can;
 * - `all`: the adapter confines its own commands, so nothing called Chrome runs;
 * - empty or absent: the spawn is not sandboxed and the shims pass through.
 *
 * A session that clears it gets the launch attempted, as before: this is a
 * refusal with a message, not a confinement.
 */
export const CHROME_BLOCKED_ENV = "AGENTPROTO_CHROME_BLOCKED"

/** Where the command guard writes its PATH shims (`@agentproto/runtime`). */
export const DEFAULT_GUARD_SHIM_DIR = (home: string = homedir()): string =>
  join(home, ".agentproto", "shims")

/** The guard's `chrome-headless-shell` shim: the refusing stand-in for the shell. */
const GUARD_CHROME_SHIM_NAME = "chrome-headless-shell"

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
  /**
   * The adapter confines its own commands with an OS sandbox (codex), so the
   * daemon's confinement may be off while system Chrome still cannot start.
   * Counts as confined on macOS (no read grant: that sandbox reads freely).
   */
  ownSandbox?: boolean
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
 *
 * A sandboxed spawn always carries {@link CHROME_BLOCKED_ENV}, installed shell
 * or not: what it cannot start does not depend on one being downloaded.
 */
export function sandboxChromeEnv(opts: SandboxChromeEnvOptions): SandboxChromeEnv {
  const platform = opts.platform ?? process.platform
  if (platform !== "darwin") return NO_CHROME
  const viaDaemon =
    opts.confined &&
    (opts.backendId === undefined ? resolveCommandSandbox()?.id : opts.backendId) === "seatbelt"
  if (!viaDaemon && !opts.ownSandbox) {
    // A daemon started inside a sandboxed session inherits its marker; the
    // sessions it spawns can start Chrome, so the marker must not follow them.
    return opts.env?.[CHROME_BLOCKED_ENV]
      ? { env: { [CHROME_BLOCKED_ENV]: "" }, readPaths: [] }
      : NO_CHROME
  }
  const env: Record<string, string> = { [CHROME_BLOCKED_ENV]: opts.ownSandbox ? "all" : "app" }
  if (opts.ownSandbox) {
    // The adapter's own sandbox stops even the headless shell, so every driver
    // that wants an executable is handed the guard's refusing shim of that
    // name: the launch stops on the line that says what to call instead.
    const refusal = join(DEFAULT_GUARD_SHIM_DIR(opts.home ?? homedir()), GUARD_CHROME_SHIM_NAME)
    if (!(opts.exists ?? existsSync)(refusal)) return { env, readPaths: [] }
    for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
      if (!opts.env?.[name]) env[name] = refusal
    }
    return { env, readPaths: [] }
  }
  const shell = findSandboxChromeHeadlessShell(opts)
  if (!shell) return { env, readPaths: [] }
  for (const name of SANDBOX_CHROME_PATH_ENV_VARS) {
    if (!opts.env?.[name]) env[name] = shell
  }
  return { env, readPaths: [dirname(shell)] }
}

/** Command that installs the shell where {@link findSandboxChromeHeadlessShell} looks. */
export const CHROME_HEADLESS_SHELL_INSTALL_HINT =
  "npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.agentproto/chrome-headless-shell"

/**
 * Short instruction for a macOS session whose commands run under an OS
 * sandbox. Both branches open with the same ban; what they offer instead
 * differs, because the two sandboxes differ:
 *
 * - the daemon confines the spawn (`confined`): the headless shell it exported
 *   through {@link SANDBOX_CHROME_PATH_ENV_VARS} runs inside that profile, so
 *   the text names it with the flags a screenshot or a PDF needs (a full
 *   `/Applications/Google Chrome.app/...` path ignores every env var);
 * - the adapter confines its own commands (`ownSandbox`, codex): nothing called
 *   Chrome runs there, so the only route is the daemon's `page_render`, which
 *   renders outside the sandbox. That branch names no binary, no path and no
 *   flag, and it states the tool as a condition the agent checks against its own
 *   tool list rather than as a capability it is assumed to have — the harness
 *   cannot see that session's surface, and the command guard refuses the launch
 *   with the same instruction (`command-guard-shim.ts` in the runtime).
 *
 * `undefined` when the sandbox does not apply.
 */
export function sandboxChromeGuidance(
  opts: Pick<SandboxChromeEnvOptions, "confined" | "ownSandbox" | "platform"> & { shell: string | null },
): string | undefined {
  const platform = opts.platform ?? process.platform
  if (platform !== "darwin" || !(opts.confined || opts.ownSandbox)) return undefined
  const head =
    "Browser rule (macOS sandbox): never launch Chrome or any Chrome app bundle from a command, by name or by " +
    "path. It aborts in this sandbox and macOS shows the operator a crash dialog."
  if (opts.ownSandbox) {
    return (
      `${head} For a screenshot or a PDF call the daemon tool page_render if it is in your tool list ` +
      "(source: the page in your working directory, or an http(s) address; format: png or pdf; out: a file " +
      "name): it renders outside this sandbox and answers the file's path. If page_render is not in your tool " +
      "list, or it answers render:unavailable, say so and stop."
    )
  }
  if (!opts.shell) {
    return (
      `${head} No chrome-headless-shell is installed (${CHROME_HEADLESS_SHELL_INSTALL_HINT}): ` +
      "do not render with Chrome; say so and use another tool, or ask the operator to install it."
    )
  }
  const flags =
    "Screenshot: --headless --disable-gpu --no-sandbox --hide-scrollbars --window-size=1280,800 " +
    "--user-data-dir=<work dir>/profile --screenshot=<out>.png file://<page>.html. " +
    "PDF: same flags with --no-pdf-header-footer --print-to-pdf=<out>.pdf."
  return `${head} For screenshots and PDFs use the headless shell at ${opts.shell} (also in $AGENTPROTO_CHROME_PATH). ${flags}`
}
