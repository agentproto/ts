/**
 * The package a site publishes, built so the same files always give the same
 * bytes — and therefore the same `sha256:` digest, which is what an approval
 * pins (contract §2, §3).
 *
 * Three sources of drift are removed on purpose:
 *   - entries are sorted by their UTF-8 path, so directory order and the
 *     order a caller happens to walk a tree never matter;
 *   - every header carries `mtime` 0, `uid`/`gid` 0, empty `uname`/`gname`
 *     and a mode derived from the executable bit only (0644 or 0755), so a
 *     checkout in one place and a copy in another agree;
 *   - the gzip wrapper is written with `MTIME` 0 by zlib, so re-compressing
 *     the same tar never changes a byte.
 *
 * What a package may NOT contain is a refusal, never a warning: only regular
 * files and directories, no symlink, no hard link, no device, no pipe, no
 * absolute path, no `..`, no backslash, no control character, no duplicate,
 * and no path a portable tar header would have to describe with a PAX
 * extension. Bounds (20 MiB, 2000 entries) are checked while reading, so an
 * oversized tree fails before anything is built.
 *
 * Nothing here writes to disk or calls the network.
 */

import { createHash } from "node:crypto"
import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import { basename, join, resolve, sep } from "node:path"
import { gzipSync } from "node:zlib"

import {
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_ENTRIES,
  SiteError,
} from "./types.js"

/** One file of the package: a path relative to the package root, and bytes. */
export interface ArchiveEntry {
  path: string
  content: Uint8Array
  /** 0755 for an executable, 0644 otherwise. Default 0644. */
  mode?: number
}

/** A built package: the gzip bytes, what they hash to, and what went in. */
export interface BuiltArchive {
  bytes: Uint8Array
  /** `sha256:<64 lower-case hex>` of `bytes`. */
  digest: string
  /** Entry paths, sorted as written. */
  paths: string[]
  /** Sum of the file sizes, before the tar headers. */
  uncompressedBytes: number
}

export interface ArchiveLimits {
  maxBytes?: number
  maxEntries?: number
}

const BLOCK = 512
/** Default file mode: 0644. Executables are 0755. */
const MODE_FILE = 0o644
const MODE_EXEC = 0o755

/**
 * Names a package never carries: they hold credentials or version-control
 * state a hosting machine must never receive. A match is a refusal.
 */
const REFUSED_NAMES: Readonly<Record<string, string>> = {
  ".git": "version-control state",
  ".ssh": "an SSH configuration and its keys",
  ".aws": "an AWS configuration and its keys",
  ".config": "a user configuration directory",
  ".npmrc": "a registry configuration, which may carry a token",
}

/**
 * Why a name is refused outright, or `undefined` when it is allowed. Matched
 * on the lower-cased name: `.ENV`, `.Netrc` and `ID_RSA` are the same file to
 * a hosting machine as their lower-case spelling.
 */
/**
 * The characters a packaged path may use, and where it may start: the rule the
 * receiving packer enforces on its side. A path outside it is refused HERE,
 * before a card is opened, because the person who approves a package must not
 * approve one that the packer will reject afterwards.
 */
/** The four private-key file names, and nothing else that begins with `id_`. */
const SSH_KEY_NAMES: ReadonlySet<string> = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"])

const PORTABLE_PATH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

function refusedName(name: string): string | undefined {
  const lower = name.toLowerCase()
  const known = REFUSED_NAMES[lower]
  if (known) return known
  if (lower.startsWith(".env")) return "an environment file"
  if (lower.endsWith(".pem") || lower.endsWith(".key")) {
    return `a ${lower.endsWith(".pem") ? ".pem" : ".key"} file`
  }
  if (lower === ".netrc" || lower === "_netrc") return "a credential file"
  if (SSH_KEY_NAMES.has(lower)) return "an SSH private key"
  return undefined
}

function refuse(path: string, why: string): never {
  throw new SiteError("archive_unsafe", `the package cannot carry ${JSON.stringify(path)}: ${why}.`)
}

export function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

/** Compare two paths by code unit, which is byte order for the ASCII we accept. */
function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** A path a package may carry, or a refusal naming the rule it breaks. */
function assertArchivePath(path: string): string {
  if (path.length === 0) refuse("", "its path is empty")
  if (path.startsWith("/")) refuse(path, "package paths are relative to the package root")
  if (path.includes("\\")) refuse(path, "package paths use forward slashes")
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) refuse(path, "it carries a control character")
  }
  const segments = path.split("/")
  for (const segment of segments) {
    if (segment === "") refuse(path, "it has an empty path segment")
    if (segment === "." || segment === "..") refuse(path, "it walks out of the package")
    if (Buffer.byteLength(segment, "utf8") > 100) {
      // A longer segment needs a PAX header, which the receiving side refuses.
      refuse(path, "one of its segments is longer than 100 bytes")
    }
    const refused = refusedName(segment)
    if (refused) refuse(path, `it is ${refused}`)
  }
  if (!PORTABLE_PATH.test(path)) {
    refuse(
      path,
      "its path uses characters a package may not carry: ASCII letters, digits, dot, underscore, hyphen and slash only, starting with a letter or a digit",
    )
  }
  if (Buffer.byteLength(path, "utf8") > 255) refuse(path, "its path is longer than 255 bytes")
  return path
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0")
  if (text.length > length - 1) {
    throw new SiteError("archive_too_large", "a package entry is too large to describe in a tar header")
  }
  target.set(Buffer.from(text, "ascii"), offset)
  target[offset + length - 1] = 0
}

function writeString(target: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, "utf8")
  target.set(bytes.subarray(0, Math.min(bytes.length, length)), offset)
}

/**
 * One ustar header. Every volatile field is pinned: `mtime` 0, `uid`/`gid` 0,
 * `uname`/`gname` empty, `devmajor`/`devminor` zeroed, `typeflag` `0` (a
 * regular file). No PAX, no GNU long name: a path that would need one was
 * refused before reaching here.
 */
function header(entry: ArchiveEntry): Uint8Array {
  const path = assertArchivePath(entry.path)
  const block = new Uint8Array(BLOCK)
  let name = path
  let prefix = ""
  if (Buffer.byteLength(path, "utf8") > 100) {
    // Split at a slash so the (155-byte) prefix + the (100-byte) name hold it.
    const segments = path.split("/")
    for (let cut = segments.length - 1; cut > 0; cut--) {
      const tail = segments.slice(cut).join("/")
      const head = segments.slice(0, cut).join("/")
      if (Buffer.byteLength(tail, "utf8") <= 100 && Buffer.byteLength(head, "utf8") <= 155) {
        name = tail
        prefix = head
        break
      }
    }
    if (prefix === "") refuse(path, "no ustar prefix split fits it")
  }
  writeString(block, 0, 100, name)
  writeOctal(block, 100, 8, entry.mode ?? MODE_FILE)
  writeOctal(block, 108, 8, 0) // uid
  writeOctal(block, 116, 8, 0) // gid
  writeOctal(block, 124, 12, entry.content.byteLength)
  writeOctal(block, 136, 12, 0) // mtime — pinned, never the file's
  block.fill(0x20, 148, 156) // checksum field reads as spaces while summing
  block[156] = 0x30 // typeflag "0": a regular file
  writeString(block, 257, 6, "ustar\0")
  writeString(block, 263, 2, "00")
  // uname / gname stay empty, devmajor / devminor stay zero.
  writeString(block, 345, 155, prefix)

  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += block[i]!
  // 6 octal digits, NUL, space — the layout every tar reader expects.
  writeString(block, 148, 7, sum.toString(8).padStart(6, "0"))
  block[154] = 0
  block[155] = 0x20
  return block
}

/** A 512-byte block padded with zeros, as tar requires. */
function padToBlock(bytes: Uint8Array): number {
  const remainder = bytes.byteLength % BLOCK
  return remainder === 0 ? 0 : BLOCK - remainder
}

/**
 * Build the package. `entries` may arrive in any order; the result is the
 * same for the same content, always. A duplicate path or a refused path
 * fails here too, because this is the one door every caller goes through.
 */
export function buildArchive(
  entries: readonly ArchiveEntry[],
  limits: ArchiveLimits = {},
): BuiltArchive {
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES
  const maxBytes = limits.maxBytes ?? MAX_ARCHIVE_BYTES
  const sorted = [...entries].sort((a, b) => byPath(a.path, b.path))
  if (sorted.length > maxEntries) {
    throw new SiteError(
      "archive_too_large",
      `the package has ${sorted.length} entries and the limit is ${maxEntries}.`,
    )
  }
  let total = 0
  let previous: string | undefined
  for (const entry of sorted) {
    assertArchivePath(entry.path)
    if (previous !== undefined && previous === entry.path) refuse(entry.path, "the package carries it twice")
    previous = entry.path
    total += entry.content.byteLength
  }
  if (total > maxBytes) {
    throw new SiteError(
      "archive_too_large",
      `the package is ${Math.ceil(total / 1024)} KiB and the limit is ${Math.floor(maxBytes / 1024)} KiB.`,
    )
  }

  const chunks: Uint8Array[] = []
  for (const entry of sorted) {
    chunks.push(header(entry))
    chunks.push(entry.content)
    const padding = padToBlock(entry.content)
    if (padding > 0) chunks.push(new Uint8Array(padding))
  }
  // Two zero blocks end a tar stream.
  chunks.push(new Uint8Array(BLOCK * 2))

  const tar = Buffer.concat(chunks)
  // level 9 is fixed so the bytes never depend on a build's default; zlib
  // writes MTIME 0 in the gzip header, so the wrapper is stable too.
  const bytes = new Uint8Array(gzipSync(tar, { level: 9 }))
  return {
    bytes,
    digest: digestOf(bytes),
    paths: sorted.map(e => e.path),
    uncompressedBytes: total,
  }
}

/** The session facts a publish is confined to. */
export interface ConfiningSession {
  cwd?: string
  /** True when the session runs inside a sandbox: its `cwd` is a box path. */
  remote?: boolean
  sandboxId?: string
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/**
 * The directory a publish may read, confined to the session that asks for it.
 *
 * - A session inside a sandbox is refused outright (`source_not_local`): its
 *   working directory belongs to the box and is never resolved on this
 *   machine, and bringing a box's files back is a later lot.
 * - Both sides go through `realpath`, so neither a symlinked source nor a
 *   symlinked working directory can step outside.
 * - The working directory itself must not be the home directory or a parent of
 *   it: a bound that bounds everything bounds nothing.
 * - The source must sit under that working directory.
 */
export async function resolveConfinedSource(
  sourceDir: string,
  session: ConfiningSession,
  homeDir: string,
  daemonHomeDir?: string,
): Promise<string> {
  if (session.remote === true || session.sandboxId !== undefined) {
    throw new SiteError(
      "source_not_local",
      "this session runs in a sandbox, so its files live in the box and cannot be packaged from this machine; publish from a session on the daemon's own machine (bringing a box's files back is not part of this lot)",
    )
  }
  if (!session.cwd) {
    throw new SiteError(
      "source_unreadable",
      "the session this publish acts for records no working directory, so no source can be confined to it",
    )
  }
  let root: string
  let cwd: string
  let home: string
  try {
    ;[root, cwd, home] = await Promise.all([
      realpath(resolve(sourceDir)),
      realpath(resolve(session.cwd)),
      realpath(resolve(homeDir)).catch(() => resolve(homeDir)),
    ])
  } catch {
    throw new SiteError(
      "source_unreadable",
      "the source directory or the session's working directory does not resolve",
    )
  }
  // The daemon's own home holds credentials of every provider (site-creds,
  // tunnel sessions, agent profiles): a source there, or one that contains it,
  // would package them into a site.
  if (daemonHomeDir !== undefined) {
    const daemonHome = await realpath(resolve(daemonHomeDir)).catch(() => resolve(daemonHomeDir))
    if (isInside(root, daemonHome) || isInside(daemonHome, root)) {
      throw new SiteError(
        "source_outside_session",
        "the source is (or contains) the daemon's own home directory, which holds provider credentials; package a project directory instead",
      )
    }
  }
  if (cwd === home || isInside(home, cwd)) {
    throw new SiteError(
      "source_outside_session",
      "the session's working directory is the home directory or one of its parents, which would confine nothing; move the package into a project directory",
    )
  }
  if (!isInside(root, cwd)) {
    throw new SiteError(
      "source_outside_session",
      "the source directory is outside the working directory of the session this publish acts for; a package is only ever read from inside it",
    )
  }
  return root
}

/**
 * Read a directory into entries. Sorted; only regular files and directories
 * pass, everything else is refused with the rule it breaks.
 */
export async function readSourceTree(
  root: string,
  limits: ArchiveLimits = {},
): Promise<ArchiveEntry[]> {
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES
  const maxBytes = limits.maxBytes ?? MAX_ARCHIVE_BYTES
  const absolute = resolve(root)
  let rootStat
  try {
    rootStat = await lstat(absolute)
  } catch {
    throw new SiteError("source_unreadable", "there is nothing to package at the given source directory")
  }
  if (!rootStat.isDirectory()) {
    throw new SiteError("source_unreadable", "the source must be a directory")
  }
  const refusedRoot = refusedName(basename(absolute))
  if (refusedRoot) refuse(basename(absolute), `it is ${refusedRoot}`)

  const entries: ArchiveEntry[] = []
  let total = 0

  const walk = async (relative: string): Promise<void> => {
    const dirPath = relative === "" ? absolute : join(absolute, relative)
    const names = (await readdir(dirPath)).sort(byPath)
    for (const name of names) {
      const childRelative = relative === "" ? name : `${relative}/${name}`
      const childPath = join(dirPath, name)
      assertArchivePath(childRelative)
      const stat = await lstat(childPath)
      if (stat.isSymbolicLink()) refuse(childRelative, "the package carries no symbolic link")
      if (stat.isDirectory()) {
        await walk(childRelative)
        continue
      }
      if (!stat.isFile()) refuse(childRelative, "only regular files and directories belong in a package")
      if (stat.nlink > 1) refuse(childRelative, "the package carries no hard link")
      if (entries.length >= maxEntries) {
        throw new SiteError("archive_too_large", `the source has more than ${maxEntries} files.`)
      }
      total += stat.size
      if (total > maxBytes) {
        throw new SiteError(
          "archive_too_large",
          `the source is over ${Math.floor(maxBytes / 1024)} KiB for the files read so far.`,
        )
      }
      const content = await readFile(childPath)
      const mode = (stat.mode & 0o100) !== 0 ? MODE_EXEC : MODE_FILE
      entries.push({ path: childRelative, content, mode })
    }
  }

  await walk("")
  return entries
}

/** Read a directory and build its package in one step. */
export async function archiveSourceTree(
  root: string,
  limits: ArchiveLimits = {},
): Promise<BuiltArchive> {
  return buildArchive(await readSourceTree(root, limits), limits)
}
