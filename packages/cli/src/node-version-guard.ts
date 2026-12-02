/**
 * Known-bad Node.js versions for the daemon.
 *
 * A Node release can be unusable for the daemon even though it satisfies
 * `engines.node`: some dependency the daemon loads calls an OS API that
 * throws on that exact release. The daemon then crash-loops with no hint
 * about the cause, so we refuse to boot on a known-bad version and print
 * the reason plus the fix.
 *
 * Keep the table small and explicit. Add one entry per broken range; `from`
 * is the first broken version (inclusive) and `to` the first fixed version
 * (exclusive; omit it for "every later release"). `platforms` scopes an
 * entry to the OSes it breaks on.
 */

import { spawn } from "node:child_process"

export interface KnownBadNodeRelease {
  /** First broken version, inclusive (`24.21.0`). */
  from: string
  /** First fixed version, exclusive (`24.23.0`); omitted means all later. */
  to?: string
  platforms: readonly NodeJS.Platform[]
  reason: string
}

/** Environment variable that allows starting anyway, with a loud warning. */
export const NODE_GUARD_OVERRIDE_ENV = "AGENTPROTO_ALLOW_UNSAFE_NODE"

/** The fix printed in every refusal (Node version + how to repoint the service). */
export const KNOWN_BAD_NODE_FIX =
  "install Node 24.23.0 or later, then run `agentproto daemon install` to repoint the service"

export const KNOWN_BAD_NODE_RELEASES: readonly KnownBadNodeRelease[] = [
  {
    from: "24.21.0",
    to: "24.23.0",
    platforms: ["darwin", "linux"],
    reason:
      "the bundled undici calls socket.setTypeOfService unguarded, which throws an uncaught EINVAL on this platform (fixed in Node 24.23.0)",
  },
]

export interface ParsedNodeVersion {
  major: number
  minor: number
  patch: number
}

/** Parse `v24.21.0`, `24.21.0-nightly`, `24.21.0` into numbers. */
export function parseNodeVersion(raw: string): ParsedNodeVersion | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null
  }
  return { major, minor, patch }
}

function compareParsedVersions(a: ParsedNodeVersion, b: ParsedNodeVersion): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

/** The matching known-bad entry for `raw`, or `null` when the version is fine. */
export function findKnownBadNodeVersion(
  raw: string,
  platform: NodeJS.Platform,
): KnownBadNodeRelease | null {
  const version = parseNodeVersion(raw)
  if (!version) return null
  for (const release of KNOWN_BAD_NODE_RELEASES) {
    if (!release.platforms.includes(platform)) continue
    const from = parseNodeVersion(release.from)
    if (!from || compareParsedVersions(version, from) < 0) continue
    if (release.to !== undefined) {
      const to = parseNodeVersion(release.to)
      if (to && compareParsedVersions(version, to) >= 0) continue
    }
    return release
  }
  return null
}

/** The value users see when the running Node is refused. */
export function formatKnownBadNodeMessage(
  raw: string,
  release: KnownBadNodeRelease,
  platform: NodeJS.Platform,
): string {
  const version = parseNodeVersion(raw)
  const shown = version ? `${version.major}.${version.minor}.${version.patch}` : raw.replace(/^v/, "")
  return (
    `agentproto: refusing to run the daemon on Node v${shown} (${platform}), a known-bad version.\n` +
    `  Why: ${release.reason}.\n` +
    `  Fix: ${KNOWN_BAD_NODE_FIX}.\n` +
    `  To start anyway (not recommended), set ${NODE_GUARD_OVERRIDE_ENV}=1.\n`
  )
}

/** The warning when the override is set and the daemon starts anyway. */
export function formatNodeGuardOverrideWarning(
  raw: string,
  release: KnownBadNodeRelease,
  platform: NodeJS.Platform,
): string {
  const version = parseNodeVersion(raw)
  const shown = version ? `${version.major}.${version.minor}.${version.patch}` : raw.replace(/^v/, "")
  return (
    `agentproto: WARNING: running the daemon on known-bad Node v${shown} (${platform}) because ` +
    `${NODE_GUARD_OVERRIDE_ENV} is set.\n` +
    `  Why: ${release.reason}.\n` +
    `  Fix: ${KNOWN_BAD_NODE_FIX}.\n`
  )
}

export function isNodeGuardOverrideEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[NODE_GUARD_OVERRIDE_ENV]
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim())
}

export interface NodeGuardOptions {
  /** Raw Node version, defaults to `process.version`. */
  version?: string
  /** The platform the daemon will run on, defaults to `process.platform`. */
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Sink for the message, defaults to `process.stderr`. */
  write?: (text: string) => void
}

/**
 * Refuse a known-bad Node version. Returns `1` when the caller must exit
 * non-zero, or `null` when it may continue (fine version, or the explicit
 * override is set and a warning was printed).
 */
export function guardDaemonNode(options: NodeGuardOptions = {}): number | null {
  const version = options.version ?? process.version
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const write = options.write ?? ((text: string) => process.stderr.write(text))

  const release = findKnownBadNodeVersion(version, platform)
  if (!release) return null
  if (isNodeGuardOverrideEnabled(env)) {
    write(formatNodeGuardOverrideWarning(version, release, platform))
    return null
  }
  write(formatKnownBadNodeMessage(version, release, platform))
  return 1
}

/**
 * Read the version of a Node binary at `binary` by running `<binary>
 * --version`. Resolves `null` when it cannot be probed (missing, not a
 * Node, timeout); callers treat that as "skip the guard", never as a
 * refusal.
 */
export function readNodeVersion(binary: string, timeoutMs = 5_000): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "ignore"] })
    } catch {
      finish(null)
      return
    }
    let stdout = ""
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, timeoutMs)
    child.stdout?.on("data", (chunk: unknown) => {
      stdout += String(chunk)
    })
    child.on("error", () => {
      clearTimeout(timer)
      finish(null)
    })
    child.on("exit", () => {
      clearTimeout(timer)
      const match = /(\d+\.\d+\.\d+)/.exec(stdout)
      finish(match?.[1] ?? null)
    })
  })
}

export interface InstalledServiceNodeGuardOptions {
  /** The raw plist XML (`kind: "plist"`) or systemd unit (`kind: "unit"`). */
  definition: string
  kind: "plist" | "unit"
  platform: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  write?: (text: string) => void
  /** The current process, for the common case where the service already
   *  points at it. Injectable for tests. */
  currentExecPath?: string
  currentVersion?: string
  /** Version prober for a different binary. Injectable for tests. */
  readVersion?: (binary: string) => Promise<string | null>
}

/**
 * Refuse when the Node binary baked into an installed service definition is
 * known-bad. This is the Node that WILL run the service, which can differ
 * from the Node running the CLI. An unreadable or unprobeable definition
 * never refuses.
 */
export async function guardInstalledServiceNode(
  options: InstalledServiceNodeGuardOptions,
): Promise<number | null> {
  const binary =
    options.kind === "unit"
      ? extractUnitExecBinary(options.definition)
      : extractPlistNodeBinary(options.definition)
  if (!binary) return null

  const currentExecPath = options.currentExecPath ?? process.execPath
  const version =
    binary === currentExecPath
      ? (options.currentVersion ?? process.version)
      : await (options.readVersion ?? readNodeVersion)(binary)
  if (!version) return null

  return guardDaemonNode({
    version,
    platform: options.platform,
    ...(options.env ? { env: options.env } : {}),
    ...(options.write ? { write: options.write } : {}),
  })
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

/** The first `ProgramArguments` entry (the Node binary) of a rendered plist. */
export function extractPlistNodeBinary(xml: string): string | null {
  const m = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(xml)
  return m?.[1] !== undefined ? unescapeXml(m[1]) : null
}

/** The first token of a rendered systemd unit's `ExecStart=` (the Node binary). */
export function extractUnitExecBinary(unit: string): string | null {
  const m = /^ExecStart=(.*)$/m.exec(unit)
  if (!m?.[1]) return null
  const line = m[1].trim()
  if (line.startsWith('"')) {
    const quoted = /^"((?:\\.|[^"])*)"/.exec(line)
    if (!quoted?.[1]) return null
    return quoted[1].replace(/\\(.)/g, "$1")
  }
  const first = line.split(/\s+/)[0]
  return first ? first : null
}
