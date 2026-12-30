/**
 * OS-level process confinement — macOS Seatbelt (`sandbox-exec`) and Linux
 * bubblewrap (`bwrap`) backends for wrapping a spawned argv.
 *
 * Extracted from `@agentproto/runtime`'s original `command-tools.ts`-only
 * use (which still consumes this package for `command_execute`) so
 * `@agentproto/driver-agent-cli` can wrap its OWN adapter-child spawn
 * (`define-agent-cli.ts` / `print-arm.ts`) through the identical policy and
 * backends, without creating a circular package dependency — `runtime`
 * depends on `driver-agent-cli` (it spawns adapter sessions), so
 * `driver-agent-cli` cannot depend back on `runtime`. This package has zero
 * workspace dependencies; both sides depend on it.
 *
 * The allowlist (`command-tools.ts` in `runtime`) gates WHICH binary may
 * run; this bounds what that binary (or, for the adapter-spawn use, the
 * agent-cli child itself) may READ/WRITE and — in strict mode — reach on
 * the network. It closes the residual gap where an allowlisted interpreter
 * (`bash`, `node`, `python3`, …) reads `~/.ssh/id_rsa` or exfiltrates: the
 * cwd anchor bounds the working directory, not what the process opens.
 *
 * The Seatbelt profile was validated empirically (2026-07): under it `node`
 * / `cat` read workspace files fine, `~/.ssh` reads fail with EPERM, and
 * strict mode makes network connects fail with EPERM. Re-validated 2026-07-22
 * against a REAL `npx`-spawned adapter child (`@agentclientprotocol/
 * claude-agent-acp`, the actual `claude-code` AGENT-CLI.md bin): npm's
 * arborist `lstat`s $HOME itself while resolving config and hard-fails with
 * EPERM without a metadata-only re-allow across $HOME (see
 * `buildSeatbeltProfile`) — content read/write and directory listing under
 * $HOME stay denied; only stat/lstat-class metadata is re-opened.
 *
 * ## Two config keys, one file, deliberately not shared (PR 6b)
 *
 * `.agentproto/command-sandbox.json` governs TWO independent confinement
 * axes that happen to live in the same file: the top-level `mode` (read by
 * `loadSandboxConfig`) confines a single `command_execute` call; the nested
 * `adapterSpawn` key (read by `loadAdapterSpawnSandboxConfig`) confines the
 * ENTIRE adapter-spawn process tree for the life of a session. A workspace
 * does NOT get `adapterSpawn` confinement for free by setting the top-level
 * `mode` — it must set `adapterSpawn.mode` explicitly. This is deliberate,
 * not an oversight: a misconfigured `command_execute` jail breaks one
 * command's execution (the caller sees a failed tool call and can retry
 * unconfined); a misconfigured adapter-spawn jail breaks the WHOLE session
 * (every tool call, every turn, for as long as the adapter runs) — a
 * strictly larger blast radius that deserves its own explicit opt-in rather
 * than silently inheriting whatever `command_execute` happened to be
 * configured with.
 */

export { isOnThisMachine, localServiceSettings } from "./local-services.js"
export { appProcessEnv } from "./app-env.js"
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export type SandboxMode = "off" | "workspace" | "strict"

/**
 * Write scope of a confinement. Absent keeps today's behavior: Seatbelt only
 * closes `$HOME` and lets a process write anywhere else (another volume,
 * `/tmp`, a checkout elsewhere). `"workspace"` limits writes to the workspace,
 * `extraWritePaths` and the OS scratch dirs; reads outside `$HOME` do not
 * change. Chosen by the launch request only, never by the config file the
 * confined process could rewrite.
 */
export type SandboxWriteScope = "workspace"

/** Per-workspace config read from `.agentproto/command-sandbox.json`. */
export interface CommandSandboxConfig {
  /**
   * - `off`       — no confinement (default; today's behavior).
   * - `workspace` — deny access to the home directory OUTSIDE the workspace
   *                 (protects ~/.ssh, ~/.aws, credentials, …); system paths
   *                 stay readable so interpreters still run. Network allowed.
   * - `strict`    — `workspace` + deny ALL network.
   */
  mode: SandboxMode
  /** Extra absolute paths to grant read access (e.g. a shared cache). */
  extraReadPaths: string[]
  /** Network policy. Forced to `deny` when `mode === "strict"`. */
  network: "deny" | "allow"
}

/** Inputs the backend needs to build a confinement for one command. */
export interface SandboxPolicy {
  workspace: string
  extraReadPaths: string[]
  /**
   * Extra absolute paths to grant READ+WRITE access, outside the
   * workspace — e.g. a toolchain's self-managed install directory
   * (`~/Library/pnpm/.tools`) or a per-spawn scratch dir created before
   * the wrap (`CLAUDE_CONFIG_DIR`'s mkdtemp'd settings dir). Unlike
   * `extraReadPaths`, these are also writable. Defaults to `[]` when
   * omitted by a caller built against the pre-`extraWritePaths` shape.
   */
  extraWritePaths?: string[]
  /**
   * Filesystem zones. When set, the policy switches from "the workspace is
   * read+write" to an explicit read-only / writable split, and EVERY write
   * outside the writable zones (and a small set of scratch locations a
   * process cannot run without: `/dev`, the OS temp dirs) is denied:
   *
   * - the `workspace` (the session's cwd) becomes READ-ONLY;
   * - `readOnly` paths are readable, not writable;
   * - `writable` paths are readable and writable;
   * - `hidden` paths are denied for read AND write (Seatbelt; bwrap hides
   *   them by never binding them), except where a readable/writable zone
   *   re-opens a subtree inside them — zones always win over `hidden`.
   *
   * `extraReadPaths` / `extraWritePaths` keep their meaning on top of the
   * zones (toolchain caches, the per-spawn claude config dir).
   */
  zones?: SandboxZones
  /** See {@link SandboxWriteScope}. Ignored when `zones` is set (zones
   *  already close every write outside the writable zones). */
  writeScope?: SandboxWriteScope
  /**
   * Absolute paths denied for read AND write, whatever else opens them: the
   * built-in toolchain reads, `extraReadPaths`, `extraWritePaths`, the
   * workspace and every zone. Emitted last (Seatbelt) / mounted last (bwrap),
   * for both the path as given and its real path. Same mechanism as
   * `zones.unreadable`, usable without zones.
   */
  unreadable?: string[]
  network: "deny" | "allow"
}

/** The filesystem-zone half of a {@link SandboxPolicy}. */
export interface SandboxZones {
  readOnly: string[]
  writable: string[]
  hidden?: string[]
  /**
   * Files/dirs denied for read AND write even inside a readable or writable
   * zone (secrets found inside an operator-granted read tree). Unlike
   * `hidden`, no zone can re-open them: Seatbelt emits the deny last, bwrap
   * mounts `/dev/null` (file) or an empty tmpfs (dir) over them last.
   */
  unreadable?: string[]
  /**
   * When set, this machine's own addresses are closed to the process, except these TCP ports, and so are the Unix sockets outside
   * the writable zones and `extraWritePaths`. The internet stays open. A server the process starts itself is closed to it too.
   * Seatbelt only: a backend without {@link CommandSandbox.closesThisMachine} refuses the policy.
   */
  localPorts?: number[]
}

export interface CommandSandbox {
  readonly id: string
  /** True when the backend enforces {@link SandboxZones.localPorts}. */
  readonly closesThisMachine?: true
  /**
   * Wrap `argv` so the command runs confined, returning the new argv to spawn
   * (e.g. `["sandbox-exec", "-p", <profile>, ...argv]`). An empty argv is
   * returned as-is. Throws {@link SandboxConfigError} (fail closed) when the
   * workspace's sandbox config path is a broken symbolic link.
   */
  wrap(argv: string[], policy: SandboxPolicy): string[]
}

const CONFIG_REL = ".agentproto/command-sandbox.json"

export const DEFAULT_SANDBOX_CONFIG: CommandSandboxConfig = {
  mode: "off",
  extraReadPaths: [],
  network: "allow",
}

/**
 * Escape hatch: overrides the workspace config file's `mode` when set to a
 * valid `SandboxMode`, without editing the tracked `.agentproto/
 * command-sandbox.json`. Two directions this matters: forcing `off` when a
 * workspace has opted into `workspace`/`strict` but one call legitimately
 * needs broad access (e.g. a one-off `pnpm install`), or forcing `workspace`/
 * `strict` on for a session/CI run without committing a config file. Any
 * other value (unset, typo, empty) is ignored and the file/default applies.
 */
export const COMMAND_SANDBOX_MODE_ENV = "AGENTPROTO_COMMAND_SANDBOX_MODE"

/**
 * Load + normalize the per-workspace sandbox config. Missing file, bad JSON, or
 * an unknown mode all fall back to `off` (fail-open on config, not on
 * confinement — a broken config must not silently pretend to sandbox; that's
 * surfaced by the caller when a mode is set but no backend exists).
 * `COMMAND_SANDBOX_MODE_ENV`, when set to a valid mode, overrides whatever the
 * file (or the default) resolved to.
 */
export async function loadSandboxConfig(
  workspace: string,
): Promise<CommandSandboxConfig> {
  const path = resolve(workspace, CONFIG_REL)
  let resolved = DEFAULT_SANDBOX_CONFIG
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(
        await readFile(path, "utf8"),
      ) as Partial<CommandSandboxConfig>
      const mode: SandboxMode =
        parsed.mode === "workspace" || parsed.mode === "strict"
          ? parsed.mode
          : "off"
      const extraReadPaths = Array.isArray(parsed.extraReadPaths)
        ? parsed.extraReadPaths.filter((x): x is string => typeof x === "string")
        : []
      // strict implies network deny; workspace honors the field (default allow).
      const network: "deny" | "allow" =
        mode === "strict" || parsed.network === "deny" ? "deny" : "allow"
      resolved = { mode, extraReadPaths, network }
    } catch {
      resolved = DEFAULT_SANDBOX_CONFIG
    }
  }
  const envMode = process.env[COMMAND_SANDBOX_MODE_ENV]
  if (envMode === "off" || envMode === "workspace" || envMode === "strict") {
    return {
      ...resolved,
      mode: envMode,
      network: envMode === "strict" ? "deny" : resolved.network,
    }
  }
  return resolved
}

/**
 * Confinement config for the ADAPTER-SPAWN axis — a distinct, explicit
 * `adapterSpawn` key in the same `.agentproto/command-sandbox.json` file
 * `loadSandboxConfig` reads (see the module doc for why this isn't just the
 * top-level `mode`).
 */
export interface AdapterSpawnSandboxConfig {
  /**
   * `undefined` ⇒ the file has no `adapterSpawn` key at all (or no file
   * exists) — this axis was never engaged by the workspace, so a caller
   * that also passed no explicit mode stays silently unconfined (today's
   * behavior). A resolved `SandboxMode`, INCLUDING explicit `"off"`, means
   * the workspace (or `ADAPTER_COMMAND_SANDBOX_MODE_ENV`) engaged this axis
   * on purpose.
   */
  mode: SandboxMode | undefined
  /** Extra read-only paths merged with the adapter-spawn wrapper's own
   *  built-in toolchain defaults (`defaultToolchainReadPaths()`). */
  extraReadPaths: string[]
  /** Extra read+write paths merged with the built-in toolchain defaults
   *  (`defaultToolchainWritePaths()`). */
  extraWritePaths: string[]
  /** Network policy. Forced to `deny` when `mode === "strict"`. */
  network: "deny" | "allow"
}

const DEFAULT_ADAPTER_SPAWN_SANDBOX_CONFIG: AdapterSpawnSandboxConfig = {
  mode: undefined,
  extraReadPaths: [],
  extraWritePaths: [],
  network: "allow",
}

/**
 * Escape hatch for the adapter-spawn axis, mirroring `COMMAND_SANDBOX_MODE_ENV`
 * but kept as a SEPARATE env var rather than reusing it — forcing
 * `command_execute` into `workspace` mode for a CI run should not, as a side
 * effect, also confine every adapter's own process tree (and vice versa).
 */
export const ADAPTER_COMMAND_SANDBOX_MODE_ENV =
  "AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE"

/**
 * Load + normalize the adapter-spawn confinement config from the `adapterSpawn`
 * key of `.agentproto/command-sandbox.json`. Missing file / bad JSON / no
 * `adapterSpawn` key ⇒ `mode: undefined` (axis untouched, NOT `"off"` — see
 * `AdapterSpawnSandboxConfig.mode`'s doc for why that distinction matters).
 * An `adapterSpawn` key that IS present but carries an unknown/missing `mode`
 * resolves to `"off"`, matching `loadSandboxConfig`'s fail-open-on-config
 * posture. `ADAPTER_COMMAND_SANDBOX_MODE_ENV`, when set to a valid mode,
 * overrides whatever the file resolved to.
 */
export async function loadAdapterSpawnSandboxConfig(
  workspace: string,
): Promise<AdapterSpawnSandboxConfig> {
  const path = resolve(workspace, CONFIG_REL)
  let resolved = DEFAULT_ADAPTER_SPAWN_SANDBOX_CONFIG
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as {
        adapterSpawn?: Record<string, unknown>
      }
      const raw = parsed.adapterSpawn
      if (raw && typeof raw === "object") {
        const mode: SandboxMode =
          raw.mode === "workspace" || raw.mode === "strict" || raw.mode === "off"
            ? raw.mode
            : "off"
        const extraReadPaths = Array.isArray(raw.extraReadPaths)
          ? raw.extraReadPaths.filter((x): x is string => typeof x === "string")
          : []
        const extraWritePaths = Array.isArray(raw.extraWritePaths)
          ? raw.extraWritePaths.filter((x): x is string => typeof x === "string")
          : []
        const network: "deny" | "allow" =
          mode === "strict" || raw.network === "deny" ? "deny" : "allow"
        resolved = { mode, extraReadPaths, extraWritePaths, network }
      }
    } catch {
      resolved = DEFAULT_ADAPTER_SPAWN_SANDBOX_CONFIG
    }
  }
  const envMode = process.env[ADAPTER_COMMAND_SANDBOX_MODE_ENV]
  if (envMode === "off" || envMode === "workspace" || envMode === "strict") {
    return {
      ...resolved,
      mode: envMode,
      network: envMode === "strict" ? "deny" : resolved.network,
    }
  }
  return resolved
}

/** Escape a path for embedding in an SBPL string literal. */
function sbplQuote(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

/**
 * Resolve `p` through symlinks even when it (or its tail) doesn't exist yet:
 * realpath the nearest existing ancestor and re-append the rest. Seatbelt
 * matches `subpath` against the real path of the vnode, so a zone given as
 * `/tmp/x` (a symlink into `/private/tmp`) or a not-yet-created run
 * workspace must be canonicalized or the rule silently never matches.
 */
export function canonicalizePath(p: string): string {
  const abs = resolve(p)
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.unshift(cur.slice(parent.length).replace(/^\/+/, ""))
      cur = parent
    }
  }
}

/** Scratch locations a process can't run without; writable under zones. */
const SEATBELT_SCRATCH_WRITE_PATHS: readonly string[] = [
  "/dev",
  "/private/tmp",
  "/private/var/folders",
]

/**
 * The rules of {@link SandboxZones.localPorts}. The order matters: Seatbelt keeps the last rule that matches, and the ports are
 * opened after both denies. Name lookups go through a system socket, which stays open.
 */
function localNetworkRules(policy: SandboxPolicy): string[] {
  const ports = policy.zones?.localPorts
  if (ports === undefined) return []
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SandboxConfigError(`not a port: ${String(port)}`)
  }
  const sockets = [...(policy.zones?.writable ?? []), ...(policy.extraWritePaths ?? [])].map(canonicalizePath)
  return [
    '(deny network-outbound (remote ip "localhost:*"))',
    "(deny network-outbound (remote unix-socket))",
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    ...sockets.map(p => `(allow network-outbound (subpath "${sbplQuote(p)}"))`),
    ...unreadablePaths(policy).map(p => `(deny network-outbound (subpath "${sbplQuote(p)}"))`),
    ...ports.map(port => `(allow network-outbound (remote ip "localhost:${port}"))`),
  ]
}

/**
 * Executables of the Chromium-family macOS app bundles (Google Chrome and its
 * Beta/Dev/Canary channels, Chrome for Testing, Chromium), as an SBPL regex
 * literal. The match is on the bundle name, so the nested helper apps (inside
 * `Contents/Frameworks`) are refused too; they only run after the main binary.
 */
const SEATBELT_CHROME_APP_EXEC_REGEX =
  '#"/(Google Chrome[^/]*|Chromium)\\.app/Contents/MacOS/[^/]+$"'

/**
 * Build a macOS Seatbelt (SBPL) profile for the policy. Strategy: start
 * permissive (`allow default`) so interpreters can read their runtime + system
 * libraries, then DENY the whole home directory (the crown jewels — ~/.ssh,
 * ~/.aws, credentials), then RE-ALLOW the workspace subpath, any explicit
 * extra read paths (read-only), and any explicit extra write paths
 * (read+write — e.g. a toolchain's self-managed install dir living under
 * `$HOME`, which a read-only re-allow can't satisfy). SBPL is
 * last-match-wins, so the workspace/extra re-allows override the home deny.
 * Strict mode also denies all network.
 *
 * With `policy.zones` the shape changes (see {@link SandboxZones}): hidden
 * writes are denied globally (bar OS scratch dirs), hidden subtrees are
 * denied, then read-only and writable zones are re-opened in that order (so a writable data dir inside
 * a read-only app dir wins). Exported for testing.
 */
export function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const home = homedir()
  const zones = policy.zones
  const scoped = !zones && policy.writeScope === "workspace"
  // Seatbelt judges the REAL path: with zones or a write scope, a symlinked
  // grant (a cache under $HOME pointing at another volume, `/tmp`) must be
  // resolved or its rule never matches. The lexical path is granted too when
  // it differs, so the grant never depends on how the caller spelled it.
  const canon = (p: string): string =>
    zones || scoped ? canonicalizePath(p) : resolve(p)
  const grant = (ops: string, p: string): string[] => {
    const paths = new Set([canon(p)])
    if (scoped) paths.add(resolve(p))
    return [...paths].map(x => `(allow ${ops} (subpath "${sbplQuote(x)}"))`)
  }
  const ws = canon(policy.workspace)
  const parts = [
    "(version 1)",
    "(allow default)",
    `(deny file-read* file-write* (subpath "${sbplQuote(home)}"))`,
    // Metadata-only re-allow across all of $HOME (stat/lstat — existence,
    // permissions, mtime; NOT directory listing or file content, both of
    // which need file-read-data and stay denied). Empirically required
    // (2026-07): npm/npx's arborist `lstat`s ancestor directories while
    // resolving config/paths and hard-fails with EPERM on $HOME itself
    // otherwise — even for a workspace-cwd invocation that never reads
    // any OTHER file under $HOME. Without this, no npx-spawned adapter
    // (claude-agent-acp included) can even start under `workspace` mode.
    `(allow file-read-metadata (subpath "${sbplQuote(home)}"))`,
  ]
  if (zones) {
    parts.push("(deny file-write*)")
    for (const scratch of SEATBELT_SCRATCH_WRITE_PATHS) {
      parts.push(`(allow file-read* file-write* (subpath "${scratch}"))`)
    }
    for (const h of zones.hidden ?? []) {
      const p = sbplQuote(canon(h))
      parts.push(`(deny file-read* file-write* (subpath "${p}"))`)
      // Same ancestor-lstat reason as $HOME above: the app dir lives INSIDE
      // the hidden host repo, and path resolution stats every ancestor.
      parts.push(`(allow file-read-metadata (subpath "${p}"))`)
    }
    for (const ro of [policy.workspace, ...zones.readOnly]) {
      parts.push(`(allow file-read* (subpath "${sbplQuote(canon(ro))}"))`)
    }
    for (const extra of policy.extraReadPaths) {
      parts.push(`(allow file-read* (subpath "${sbplQuote(canon(extra))}"))`)
    }
    for (const rw of zones.writable) {
      parts.push(
        `(allow file-read* file-write* (subpath "${sbplQuote(canon(rw))}"))`,
      )
    }
  } else {
    if (scoped) {
      parts.push("(deny file-write*)")
      for (const scratch of SEATBELT_SCRATCH_WRITE_PATHS) {
        parts.push(`(allow file-read* file-write* (subpath "${scratch}"))`)
      }
    }
    parts.push(...grant("file-read* file-write*", policy.workspace))
    for (const extra of policy.extraReadPaths) {
      parts.push(...grant("file-read*", extra))
    }
  }
  for (const extra of policy.extraWritePaths ?? []) {
    parts.push(...grant("file-read* file-write*", extra))
  }
  // Last, so no zone or extra path allow above can re-open them.
  for (const u of unreadablePaths(policy)) {
    parts.push(`(deny file-read* file-write* (subpath "${sbplQuote(u)}"))`)
  }
  // The macOS Chrome app bundles register with the WindowServer, which this
  // profile cannot reach: they abort in `_RegisterApplication` and macOS shows
  // "Google Chrome quit unexpectedly". Refuse the exec outright (EPERM, no
  // crash, no window). `chrome-headless-shell` lives outside a `.app` bundle and
  // is unaffected.
  parts.push(`(deny process-exec* (regex ${SEATBELT_CHROME_APP_EXEC_REGEX}))`)
  // A session held in zones has no files or applications to open on the screen, nor applications to drive.
  if (zones) parts.push("(deny lsopen)", "(deny appleevent-send)")
  parts.push(...localNetworkRules(policy))
  if (policy.network === "deny") parts.push("(deny network*)")
  // The very last rules: nothing granted above can re-open them.
  parts.push(...seatbeltConfigProtection(policy.workspace))
  return parts.join("")
}

/**
 * Every path the policy closes (`unreadable` and `zones.unreadable`), each as
 * given AND resolved through symlinks, so a link and its target are both
 * covered. A path that does not exist yet keeps its resolved existing prefix:
 * Seatbelt matches by path at access time, so a file created there later is
 * denied too.
 */
function unreadablePaths(policy: SandboxPolicy): string[] {
  const out = new Set<string>()
  for (const u of [...(policy.zones?.unreadable ?? []), ...(policy.unreadable ?? [])]) {
    out.add(canonicalizePath(u))
    out.add(resolve(u))
  }
  return [...out]
}

/** Name of the directory that holds the sandbox config file. */
const CONFIG_DIR_NAME = ".agentproto"

/** The workspace's sandbox config path cannot be protected: launch refused. */
export class SandboxConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SandboxConfigError"
  }
}

/**
 * Why the config path of `workspace` cannot be protected, or `undefined`.
 * A `.agentproto` symbolic link (or a `command-sandbox.json` one) that does not
 * lead to an existing directory (file) would let a confined process create the
 * target and write the config through the link, and no rule can name a path
 * that is only decided later. So such a workspace is refused at launch, with a
 * message that says what to fix: a link chain that ends on an existing
 * directory is fine (its real path is protected), anything else is not.
 *
 * `noLinks` (bubblewrap) refuses ANY link there. A mount protects the resolved
 * directory, not the link inside the writable workspace, so the session could
 * remove the link, make a real `.agentproto` and write its own config; and a
 * link as the mount destination of the config file does not launch.
 */
export function configPathProblem(workspace: string, opts: { noLinks?: boolean } = {}): string | undefined {
  const dirPath = join(canonicalizePath(workspace), CONFIG_DIR_NAME)
  const isLink = (p: string): boolean => {
    try {
      return lstatSync(p).isSymbolicLink()
    } catch {
      return false
    }
  }
  const refuse = (p: string, what: string): string =>
    `refusing to launch confined: ${p} is a symbolic link that does not lead to an existing ${what}, ` +
    `so the sandbox config it stands for cannot be protected. Remove the link or point it at an existing ${what}.`
  if (opts.noLinks) {
    for (const p of [dirPath, join(dirPath, "command-sandbox.json")]) {
      if (isLink(p)) {
        return (
          `refusing to launch confined: ${p} is a symbolic link, and this sandbox cannot protect a linked ` +
          `sandbox config (the session could replace the link with its own file). Replace the link with the real file or directory.`
        )
      }
    }
  }
  let dir = dirPath
  if (isLink(dirPath)) {
    let cur = dirPath
    for (let hops = 0; isLink(cur); hops++) {
      if (hops >= 16) return refuse(dirPath, "directory")
      cur = resolve(dirname(cur), readlinkSync(cur))
    }
    try {
      if (!statSync(cur).isDirectory()) return refuse(dirPath, "directory")
    } catch {
      return refuse(dirPath, "directory")
    }
    dir = cur
  }
  const file = join(dir, "command-sandbox.json")
  if (isLink(file)) {
    try {
      if (!statSync(file).isFile()) return refuse(file, "file")
    } catch {
      return refuse(file, "file")
    }
  }
  return undefined
}

function assertConfigPath(workspace: string, opts: { noLinks?: boolean } = {}): void {
  const problem = configPathProblem(workspace, opts)
  if (problem) throw new SandboxConfigError(problem)
}

/**
 * Seatbelt rules that stop a confined process from rewriting the sandbox
 * config (`.agentproto/command-sandbox.json`) that decides how the NEXT
 * session or `command_execute` call is confined. Always on, in every mode.
 *
 * The loaders read exactly `<workspace>/.agentproto/command-sandbox.json`
 * (the cwd only: no parent or sub-directory search), so:
 * - the file is denied for ANY write (modify, create, delete, rename onto,
 *   chmod, hard link) at its real path and, by regex, at any depth. Seatbelt
 *   matches the resolved path, so a symlinked `.agentproto` is covered by the
 *   real-path rule;
 * - the `.agentproto` directory cannot be deleted, renamed away or have its
 *   mode changed (existing dir); when it does not exist yet, creating it at
 *   the workspace root is denied too (otherwise a renamed-in directory could
 *   carry a crafted file);
 * - the workspace directory and each ancestor cannot be deleted, renamed or
 *   chmod'ed, so the whole subtree cannot be swapped for another one.
 * Everything else under the workspace (and under `.agentproto`) stays writable.
 */
function seatbeltConfigProtection(workspace: string): string[] {
  const ws = canonicalizePath(workspace)
  const dir = canonicalizePath(join(ws, CONFIG_DIR_NAME))
  const file = canonicalizePath(join(dir, "command-sandbox.json"))
  const dirOps = "file-write-unlink file-write-mode file-write-flags file-write-owner"
  const rules = [
    `(deny file-write* (regex #"/\\.agentproto/command-sandbox\\.json$"))`,
    `(deny ${dirOps} (regex #"/\\.agentproto$"))`,
    `(deny file-write* (literal "${sbplQuote(file)}"))`,
    `(deny ${dirOps} (literal "${sbplQuote(dir)}"))`,
  ]
  if (!existsSync(dir)) {
    rules.push(`(deny file-write-create (literal "${sbplQuote(dir)}"))`)
  }
  const ancestors = new Set<string>()
  for (const start of [ws, dir]) {
    for (let cur = start; ; cur = dirname(cur)) {
      ancestors.add(cur)
      if (dirname(cur) === cur) break
    }
  }
  for (const a of ancestors) {
    if (a === dir) continue
    rules.push(`(deny ${dirOps} (literal "${sbplQuote(a)}"))`)
  }
  return rules
}

/**
 * bubblewrap counterpart. A mount point cannot be deleted or renamed
 * (EBUSY), so when the config file exists the config directory is bound onto
 * itself (still writable for its other files) and the file is bound
 * read-only on top. Cases:
 * - `.agentproto` exists without the file, is read-only zoned, or resolves
 *   outside the workspace: the whole directory is bound read-only;
 * - `.agentproto` does not exist: nothing is added HERE. {@link bwrapSandbox}
 *   `.wrap` first creates the empty directory (bwrap would create the mount
 *   point on the host anyway, since the workspace is a host bind), so a fresh
 *   workspace falls in the previous case: the directory is read-only for the
 *   session and the config file cannot be created.
 */
function bwrapConfigProtection(workspace: string, zoned: boolean): string[] {
  const ws = canonicalizePath(workspace)
  const dir = canonicalizePath(join(ws, CONFIG_DIR_NAME))
  if (!existsSync(dir)) return []
  const file = join(dir, "command-sandbox.json")
  const inside = dir === ws || dir.startsWith(ws.endsWith("/") ? ws : `${ws}/`)
  if (zoned || !inside || !existsSync(file)) return ["--ro-bind", dir, dir]
  return ["--bind", dir, dir, "--ro-bind", file, file]
}

/** macOS Seatbelt backend — wraps argv as `sandbox-exec -p <profile> …`. */
export const seatbeltSandbox: CommandSandbox = {
  id: "seatbelt",
  closesThisMachine: true,
  wrap(argv, policy) {
    if (argv.length === 0) return argv
    assertConfigPath(policy.workspace)
    return ["sandbox-exec", "-p", buildSeatbeltProfile(policy), ...argv]
  },
}

/** Read-only system directories bubblewrap binds so interpreters find their
 *  binaries + shared libraries. `--ro-bind-try` skips any that don't exist on
 *  the distro (e.g. no `/lib64` on some), so the same list is portable. */
const BWRAP_SYSTEM_DIRS: readonly string[] = [
  "/usr",
  "/usr/local",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc",
  "/opt",
]

/**
 * Build the bubblewrap argv (everything after `bwrap`). Unlike Seatbelt's
 * "deny home except workspace", bwrap is allowlist-by-construction: ONLY the
 * paths bound here are visible, so `$HOME` secrets (~/.ssh, credentials) are
 * simply absent from the mount namespace. System dirs are read-only, the
 * workspace + extra reads are bound read-only, extra writes are bound
 * read-write (`--bind-try`, not `--ro-bind-try` — e.g. a toolchain's
 * self-managed install dir, or a per-spawn scratch dir that may not exist yet
 * when the argv is built), and strict mode adds `--unshare-net` for an
 * isolated (no-connectivity) network namespace. Exported for testing.
 *
 * Empirically validated (2026-07, ubuntu container): workspace reads succeed,
 * `~/.ssh` reads fail (invisible), and `--unshare-net` makes connects fail with
 * ENETUNREACH.
 */
export function buildBwrapArgs(argv: string[], policy: SandboxPolicy): string[] {
  if (policy.zones?.localPorts !== undefined && policy.network !== "deny") {
    throw new SandboxConfigError("bubblewrap cannot close this machine's own addresses (zones.localPorts)")
  }
  const ws = resolve(policy.workspace)
  const out: string[] = [
    "--die-with-parent",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ]
  for (const d of BWRAP_SYSTEM_DIRS) out.push("--ro-bind-try", d, d)
  const zones = policy.zones
  // What is not bound is invisible, so `hidden` needs a mount only inside a
  // system directory bound just above. First, so that every grant below wins.
  for (const h of zones?.hidden ?? []) {
    const p = canonicalizePath(h)
    if (BWRAP_SYSTEM_DIRS.some(d => p.startsWith(`${canonicalizePath(d)}/`)) && existsSync(p)) out.push("--tmpfs", p)
  }
  // Zoned: the workspace is read-only and each writable zone is bound
  // read-write AFTER it — a later mount over a subtree of an earlier one
  // wins, so a writable data dir inside a read-only app dir stays writable.
  out.push(zones ? "--ro-bind" : "--bind", ws, ws)
  for (const extra of policy.extraReadPaths) {
    const p = resolve(extra)
    out.push("--ro-bind-try", p, p)
  }
  for (const ro of zones?.readOnly ?? []) {
    const p = resolve(ro)
    out.push("--ro-bind-try", p, p)
  }
  for (const rw of zones?.writable ?? []) {
    const p = resolve(rw)
    out.push("--bind-try", p, p)
  }
  for (const extra of policy.extraWritePaths ?? []) {
    const p = resolve(extra)
    out.push("--bind-try", p, p)
  }
  // After every other bind so no earlier one can re-expose the config.
  out.push(...bwrapConfigProtection(policy.workspace, zones !== undefined))
  // Mounted last (after the config protection too) so nothing re-exposes them.
  for (const p of unreadablePaths(policy)) {
    let isDir = false
    try {
      isDir = statSync(p).isDirectory()
    } catch {
      continue
    }
    if (isDir) out.push("--tmpfs", p)
    else out.push("--ro-bind", "/dev/null", p)
  }
  if (policy.network === "deny") out.push("--unshare-net")
  out.push("--", ...argv)
  return out
}

/**
 * Create the (empty) `.agentproto` directory of an existing workspace so it
 * can be bound read-only: bwrap cannot protect a path that does not exist, and
 * would create the mount point on the host itself. Best effort; a read-only
 * workspace needs nothing.
 */
function ensureBwrapConfigDir(workspace: string): void {
  try {
    const ws = canonicalizePath(workspace)
    if (existsSync(ws)) mkdirSync(join(ws, CONFIG_DIR_NAME), { recursive: true })
  } catch {
    // read-only or racing: the protection then simply binds what exists
  }
}

/** Linux bubblewrap backend — wraps argv as `bwrap <binds> -- …`. */
export const bwrapSandbox: CommandSandbox = {
  id: "bwrap",
  wrap(argv, policy) {
    if (argv.length === 0) return argv
    assertConfigPath(policy.workspace, { noLinks: true })
    ensureBwrapConfigDir(policy.workspace)
    return ["bwrap", ...buildBwrapArgs(argv, policy)]
  },
}

/** Absolute path to a `bwrap` binary, or null when bubblewrap isn't installed. */
function bwrapAvailable(): boolean {
  return (
    existsSync("/usr/bin/bwrap") ||
    existsSync("/bin/bwrap") ||
    existsSync("/usr/local/bin/bwrap")
  )
}

/**
 * The confinement backend available on this host, or `null` when none applies
 * (macOS → Seatbelt, Linux → bubblewrap when installed, Windows unsupported).
 * Callers warn when a sandbox mode is configured but this returns null — so a
 * missing backend never silently pretends to confine.
 */
export function resolveCommandSandbox(): CommandSandbox | null {
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    return seatbeltSandbox
  }
  if (process.platform === "linux" && bwrapAvailable()) {
    return bwrapSandbox
  }
  return null
}
