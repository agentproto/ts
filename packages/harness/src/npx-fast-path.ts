import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path"

/**
 * Skip `npm exec` for an adapter launched as `npx -y <pkg>@<exact version>`
 * whose exact version already sits in npm's npx cache — exec the cached bin
 * directly instead. Same when that exact version is installed globally
 * (`npm i -g`, which is what `agentproto install` runs): `npx` does not reuse
 * it and downloads a second copy, which can exhaust a small machine's memory
 * and outlast the start timeout.
 *
 * Why (F34b, measured live 2026-09-26): before `npx` runs anything it does a
 * full arborist `loadActual()` of the project tree around the CHILD's cwd
 * (~20s warm, ~2min cold for a large pnpm monorepo), then a second one of
 * the npx cache dir under a cross-process `concurrency.lock` keyed by the
 * package spec — i.e. one lock per adapter. Every step is filesystem-bound,
 * so a concurrent worktree provision (`pnpm install` + build in its setup
 * hooks) on the same disk stretched a plain claude-code spawn to minutes,
 * which looked exactly like spawns queuing behind provisioning. The
 * daemon never held a lock; npm did the waiting.
 *
 * Only EXACT versions qualify: an unpinned spec (`-y opencode-ai`) relies on
 * npx's registry check to pick up new releases, and bypassing it would
 * silently freeze the version. Anything that doesn't resolve cleanly (not
 * present, version mismatch, ambiguous bin, Windows `.cmd` shims) returns
 * `undefined` so the caller spawns `npx` exactly as before — the fast path
 * can only ever remove work, never change which version runs.
 */
export interface NpxFastPath {
  /** Absolute path of the cached or installed bin to exec in place of `npx`. */
  bin: string
  /** The argv after the package spec — what npx would have forwarded. */
  args: string[]
  /** `<cache>/_npx/<hash>/node_modules/.bin` — npx prepends it to the
   *  child's PATH, so the fast path does too. Absent for a global install:
   *  its directory is already on that PATH, and moving it to the front would
   *  change which other commands the child finds first. */
  binDir?: string
}

/** Same key libnpmexec uses for `<cache>/_npx/<hash>`: sha512 over the
 *  sorted package specs, newline-joined, first 16 hex chars. */
export function npxCacheKey(packages: readonly string[]): string {
  return createHash("sha512")
    .update([...packages].sort((a, b) => a.localeCompare(b, "en")).join("\n"))
    .digest("hex")
    .slice(0, 16)
}

/** `name@1.2.3` (optionally scoped, optional prerelease/build) → parts;
 *  anything else (range, tag, bare name, url, path) → undefined. */
function parseExactSpec(spec: string): { name: string; version: string } | undefined {
  const m = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)@(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i.exec(spec)
  return m ? { name: m[1]!, version: m[2]! } : undefined
}

/** Where the pinned package stands in an `npx` argv: the exact spec after `-y`,
 *  with only options that name no value of their own in between, else the first
 *  argument when it is one. Anywhere else it could be the value of an option, so
 *  nothing is found rather than a wrong name. `from`: where npx's own part starts. */
function findPinnedSpec(args: readonly string[]): { index: number; from: number; name: string; version: string } | undefined {
  for (const [index, arg] of args.entries()) {
    const pin = parseExactSpec(arg)
    if (!pin) continue
    let from = index - 1
    while (isNpxOption(args[from]) && !isNpxYes(args[from])) from--
    if (isNpxYes(args[from])) return { index, from, ...pin }
  }
  const first = parseExactSpec(args[0] ?? "")
  return first ? { index: 0, from: 0, ...first } : undefined
}

const isNpxYes = (arg: string | undefined): boolean => arg !== undefined && /^(-y|--yes(=.*)?)$/.test(arg)

/** An option of npm's that changes neither the package nor what it is given, and cannot take the next argument as its value: a plain switch, or
 *  one of these three written `--name=value`. Any other is refused rather than dropped: `--package=` and `--call=` change what runs. */
const isNpxOption = (arg: string | undefined): boolean =>
  arg !== undefined && /^(--(registry|cache|loglevel)=.*|--(prefer-offline|prefer-online|offline|quiet|silent)(=(true|false))?|-[qs])$/.test(arg)

/** npm's own rule (`get-bin-from-manifest`): a lone bin wins, also under
 *  several names (`@opencode/cli`), and the first name is the one it runs;
 *  otherwise the bin named after the unscoped package name; otherwise ambiguous. */
function binNameFromManifest(name: string, bin: unknown): string | undefined {
  const unscoped = name.replace(/^@[^/]+\//, "")
  if (typeof bin === "string") return unscoped
  if (!bin || typeof bin !== "object") return undefined
  const names = Object.keys(bin)
  if (new Set(Object.values(bin)).size === 1) return names[0]
  return names.includes(unscoped) ? unscoped : undefined
}

/** The bin of a package manifest at exactly the pinned version. */
function pinnedBinName(
  packageDir: string,
  pin: { name: string; version: string },
  readFile: (p: string) => string,
): string | undefined {
  try {
    const pkg = JSON.parse(readFile(join(packageDir, "package.json"))) as { version?: unknown; bin?: unknown }
    return pkg.version === pin.version ? binNameFromManifest(pin.name, pkg.bin) : undefined
  } catch {
    return undefined
  }
}

/** The pinned package installed by `npm i -g` in a prefix on PATH:
 *  `<prefix>/bin/<bin>` linking into `<prefix>/lib/node_modules/<pkg>`. The
 *  link is checked: another package can own a command of the same name. Only
 *  npm's own POSIX layout is recognised; any other (Volta, a custom global
 *  directory) is a miss, and `npx` runs as before. */
function globalInstallBin(
  pin: { name: string; version: string },
  path: string | undefined,
  readFile: (p: string) => string,
): { bin: string; packageDir: string } | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const packageDir = join(dirname(dir), "lib", "node_modules", pin.name)
    const binName = pinnedBinName(packageDir, pin, readFile)
    if (!binName) continue
    const binPath = join(dir, binName)
    try {
      if (realpathSync(binPath).startsWith(realpathSync(packageDir) + sep)) return { bin: binPath, packageDir }
    } catch {
      // No such command in this prefix: try the next one.
    }
  }
  return undefined
}

export function resolveNpxFastPath(
  bin: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  deps?: {
    platform?: NodeJS.Platform
    home?: string
    exists?: (p: string) => boolean
    readFile?: (p: string) => string
  },
): NpxFastPath | undefined {
  if ((deps?.platform ?? process.platform) === "win32") return undefined
  if (basename(bin) !== "npx") return undefined
  const [yes, spec, ...rest] = args
  if (yes !== "-y" && yes !== "--yes") return undefined
  if (spec === undefined) return undefined
  const parsed = parseExactSpec(spec)
  if (!parsed) return undefined

  const exists = deps?.exists ?? existsSync
  const readFile = deps?.readFile ?? ((p: string) => readFileSync(p, "utf8"))
  const cacheRoot =
    env["npm_config_cache"] ?? env["NPM_CONFIG_CACHE"] ?? join(deps?.home ?? homedir(), ".npm")
  const installDir = join(cacheRoot, "_npx", npxCacheKey([spec]))
  const cachedName = pinnedBinName(join(installDir, "node_modules", parsed.name), parsed, readFile)
  if (cachedName) {
    const binDir = join(installDir, "node_modules", ".bin")
    const binPath = join(binDir, cachedName)
    if (exists(binPath)) return { bin: binPath, args: rest, binDir }
  }
  const installed = globalInstallBin(parsed, env["PATH"], readFile)
  return installed ? { bin: installed.bin, args: rest } : undefined
}

/** An app's session: the installed command to exec, and what it may read of it. */
export interface InstalledLaunch {
  bin: string
  args: string[]
  readPaths: string[]
}

/** The package an adapter runs through `npx`, and where it is installed. */
export interface PinnedPackage {
  name: string
  version: string
  /** Absent when that exact version is not installed by `npm i -g`. */
  installed?: { bin: string; packageDir: string }
}

/**
 * The exact package behind an adapter launched as `npx -y <pkg>@<version>`, and
 * whether it is installed. The one answer to "is this agent installed?", for an
 * app's session and for `agentproto install`: a command of the same name from
 * another installer, or another version, is not the package that runs.
 * Undefined when the adapter does not go through `npx` with an exact version.
 */
export function findPinnedPackage(
  bin: string,
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): PinnedPackage | undefined {
  if (basename(bin) !== "npx") return undefined
  const found = findPinnedSpec(args)
  if (!found) return undefined
  const pin = { name: found.name, version: found.version }
  // The bootstrap installer's npm prefix, in case the daemon started before it was on PATH.
  const path = [env["PATH"], join(home, ".agentproto", "npm", "bin")].filter(Boolean).join(delimiter)
  const installed = globalInstallBin(pin, path, p => readFileSync(p, "utf8"))
  return { ...pin, ...(installed ? { installed } : {}) }
}

/**
 * How an app's session starts an adapter launched through `npx`: always from
 * the pinned version installed globally. `npx` itself needs the operator's
 * shared npm cache, which such a session does not get, so a missing or stale
 * install is refused with the command that fixes it. Undefined for an adapter
 * that does not go through `npx`, and on Windows: no confinement exists there,
 * and npm's global layout is another one.
 */
export function resolveInstalledLaunch(
  id: string,
  bin: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): InstalledLaunch | undefined {
  if (platform === "win32" || basename(bin) !== "npx") return undefined
  const found = findPinnedSpec(args)
  const pin = findPinnedPackage(bin, args, env, home)
  if (!found) {
    throw new Error(`agent-cli '${id}': package not found: an app's session runs an installed package, and this agent's \`npx\` command does not name one at an exact version.`)
  }
  if (!pin?.installed) {
    throw new Error(
      `agent-cli '${id}': an app's session runs the installed ${args[found.index]}, which is not installed on this machine. ` +
        `Run \`agentproto install ${id}\`, then start the app again.`,
    )
  }
  const packageDir = realpathSync(pin.installed.packageDir)
  return {
    // The real script: a link next to it may not be visible in the confinement.
    bin: realpathSync(pin.installed.bin),
    // Only npx's own options go, from its consent flag on: what stands before is the adapter's.
    args: [...args.slice(0, found.from).filter(a => !isNpxYes(a)), ...args.slice(found.index + 1)],
    // A linked checkout is not an installed package: its directory is not opened.
    readPaths: packageDir.endsWith(join(sep, "node_modules", pin.name)) ? [packageDir] : [],
  }
}
