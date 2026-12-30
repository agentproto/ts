/**
 * The files no tool of the daemon writes, deletes or moves: the access records
 * (`<agentproto home>/access/` and all below it), their journal, and
 * `config.json` with its lock. EVERY tool that writes at a path its caller chose
 * calls this one function on the path it is about to write
 * (`protected-files-tools.test.ts` lists them).
 *
 * Paths are compared by where they really lead: symbolic links (dangling ones
 * too) and `..` are followed, existing files and folders are matched by their
 * identity on disk (so another spelling, a hard link or a second mount point is
 * the same file), and the part that does not exist yet ignores case, as the
 * usual macOS and Windows disks do.
 *
 * Limit: this binds the daemon's tools. A program with a terminal, running as
 * the same user, writes these files directly.
 */

import { readlinkSync, statSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join, parse, resolve } from "node:path"
import { agentprotoPath } from "../agentproto-home.js"

export class ProtectedPathError extends Error {
  constructor(path: string) {
    super(`"${path}" holds or contains the access records or the configuration of this host: no tool writes there`)
    this.name = "ProtectedPathError"
  }
}

/** Read at each call: the home can differ from one process (or test) to the next. */
export function protectedPaths(): string[] {
  return [["access"], ["config.json"], ["config.json.lock"], ["logs", "access-audit.jsonl"]].map(parts => agentprotoPath(...parts))
}

const SEPARATOR = process.platform === "win32" ? /[\\/]/ : /\//
const MAX_LINKS = 40

/** `path` with every link followed and every `..` applied where it stands, as the system does it. */
function physical(path: string, links = 0): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`
  const { root } = parse(absolute)
  let real = root
  for (const segment of absolute.slice(root.length).split(SEPARATOR)) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      real = dirname(real)
      continue
    }
    const next = join(real, segment)
    let target: string
    try {
      target = readlinkSync(next)
    } catch {
      real = next
      continue
    }
    if (links >= MAX_LINKS) throw new ProtectedPathError(path)
    real = physical(isAbsolute(target) ? target : `${real}/${target}`, links + 1)
  }
  return real
}

const fold = (name: string): string => name.normalize("NFC").toUpperCase().toLowerCase()

/** For each existing file or folder on the way to `path`: its identity on disk, and what is left of the path below it. */
function anchors(path: string): Map<string, string[]> {
  const found = new Map<string, string[]>()
  const below: string[] = []
  for (let at = path; ; at = dirname(at)) {
    try {
      const stat = statSync(at, { bigint: true })
      found.set(`${stat.dev}:${stat.ino}`, [...below])
    } catch {
      // Not there: only its name can be compared.
    }
    if (dirname(at) === at) return found
    below.unshift(fold(at.slice(dirname(at).length).replace(SEPARATOR, "")))
  }
}

/** Whether `inner` is `outer` or lies below it. */
function atOrBelow(inner: Map<string, string[]>, outer: Map<string, string[]>): boolean {
  return [...outer].some(([identity, names]) => {
    const own = inner.get(identity)
    return own !== undefined && names.every((name, i) => own[i] === name)
  })
}

/**
 * Throws `ProtectedPathError` when writing at `path` would touch a protected
 * file. `subtree`: the act removes, moves or fills everything below `path`, so a
 * folder that CONTAINS a protected file is refused too.
 */
export function refuseProtectedPath(path: string, opts: { subtree?: boolean } = {}): void {
  // As given, and with `..` applied on the text first: a caller may act on either.
  for (const spelling of new Set([path, resolve(path)])) {
    const target = anchors(physical(spelling))
    for (const held of protectedPaths()) {
      const guarded = anchors(physical(held))
      if (atOrBelow(target, guarded) || (opts.subtree === true && atOrBelow(guarded, target))) throw new ProtectedPathError(path)
    }
  }
}

/**
 * For an act that answers with a result: why it may not move, delete or fill one
 * of these folders, if it may not. Every SOURCE of a rename is one of them: a
 * folder moved away takes the protected files out of the places protected here.
 */
export function protectedRefusal(...folders: ReadonlyArray<string | undefined>): string | undefined {
  try {
    for (const folder of folders) if (folder !== undefined) refuseProtectedPath(folder, { subtree: true })
  } catch (err) {
    if (err instanceof ProtectedPathError) return err.message
    throw err
  }
  return undefined
}

/** What `workflow_publish` answers when `publishFile` throws. */
export function publishFailure(err: unknown): { ok: false; error: "protected_destination" | "artifact_not_found"; message: string } {
  if (err instanceof ProtectedPathError) return { ok: false, error: "protected_destination", message: err.message }
  return { ok: false, error: "artifact_not_found", message: `failed to read/copy artifact file: ${err instanceof Error ? err.message : String(err)}` }
}

/** Copies a run's artifact to the destination its caller chose. */
export async function publishFile(source: string, destination: string): Promise<void> {
  refuseProtectedPath(destination)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
}
