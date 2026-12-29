/**
 * Machine-local files (`.env*`, `*.local.json`) and their backup before a gc
 * removal.
 *
 * A repo that provisions `.env.local` into every worktree has to declare it as
 * an ignored artifact, or no worktree would ever be removable. But one of them
 * may have been edited in place, and git holds no copy. So the declaration
 * lets gc remove the worktree, and this module makes sure no version is lost:
 * a file whose bytes the main checkout holds at the same path needs nothing,
 * any other one is copied first. A backup that fails keeps the worktree.
 *
 * Backups are named by content, so many worktrees sharing one version cost
 * one file. They may hold secrets: directory 0700, files 0600, and the index
 * records paths and names, never contents.
 */

import { createHash } from "node:crypto"
import { appendFile, chmod, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { execArgv } from "./exec.js"
import { SALVAGE_ROOT, sanitizeSegment } from "./salvage.js"

/** Install trees and caches: large, regenerable, and full of packages' own `.env` samples. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  ".pnpm-vstores",
  ".turbo",
  ".cache",
  ".next",
  ".venv",
])

export function isMachineLocalFile(name: string): boolean {
  if (/\.(example|sample|template)$/.test(name)) return false
  return /^\.env($|\.)/.test(name) || name.endsWith(".local.json")
}

/** Relative paths of the machine-local regular files under `root`. Links are not followed: their target outlives the worktree or is listed itself. */
async function findMachineLocalFiles(root: string): Promise<string[]> {
  const found: string[] = []
  const pending = [""]
  while (pending.length > 0) {
    const batch = pending.splice(0, 32)
    await Promise.all(
      batch.map(async (rel) => {
        // An unreadable directory throws: what it holds is unknown, so the caller keeps the worktree.
        for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
          const path = rel ? `${rel}/${entry.name}` : entry.name
          if (entry.isDirectory()) {
            if (!SKIPPED_DIRS.has(entry.name)) pending.push(path)
          } else if (entry.isFile() && isMachineLocalFile(entry.name)) found.push(path)
        }
      }),
    )
  }
  return found.sort()
}

/** `paths` minus the ones git tracks in `worktreePath`. */
async function withoutTracked(repoRoot: string, worktreePath: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return []
  const res = await execArgv("git", ["--literal-pathspecs", "-C", worktreePath, "ls-files", "-z", "--", ...paths], repoRoot)
  if (res.exitCode !== 0) throw new Error(`git ls-files failed in ${worktreePath}: ${res.stderr.trim()}`)
  const tracked = new Set(res.stdout.split("\0"))
  return paths.filter((path) => !tracked.has(path))
}

async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null
    throw err
  }
}

export interface BackupLocalFilesInput {
  /** The main checkout: a file identical to its copy there is not backed up. */
  repoRoot: string
  repoName: string
  worktreePath: string
  branch: string | null
  /** The directory is no longer a git worktree, so tracked files cannot be told apart. */
  orphan?: boolean
  /** Override for `~/.agentproto/worktree-salvage`. */
  salvageRoot?: string
  now?: () => string
}

/**
 * Copy every machine-local file of `worktreePath` that the main checkout does
 * not hold to `<salvageRoot>/<repo>/local-files/`, fsynced before it resolves.
 * Returns the paths backed up. Throws when anything could not be read or
 * written: the caller must then remove nothing.
 */
export async function backupLocalFiles(input: BackupLocalFilesInput): Promise<string[]> {
  const found = await findMachineLocalFiles(input.worktreePath)
  const candidates = input.orphan ? found : await withoutTracked(input.repoRoot, input.worktreePath, found)
  const backedUp: string[] = []
  const lines: string[] = []
  const store = resolve(input.salvageRoot ?? SALVAGE_ROOT(), sanitizeSegment(input.repoName), "local-files")
  const at = (input.now ?? (() => new Date().toISOString()))()
  for (const path of candidates) {
    const content = await readFile(join(input.worktreePath, path))
    if ((await readIfPresent(join(input.repoRoot, path)))?.equals(content)) continue
    if (backedUp.length === 0) {
      await mkdir(store, { recursive: true, mode: 0o700 })
      await chmod(store, 0o700)
    }
    const file = `${createHash("sha256").update(content).digest("hex").slice(0, 32)}-${basename(path)}`
    if (!(await readIfPresent(join(store, file)))?.equals(content)) await writePrivate(join(store, file), content)
    backedUp.push(path)
    lines.push(JSON.stringify({ at, worktree: input.worktreePath, branch: input.branch, path, file }))
  }
  if (lines.length > 0) await appendFile(join(store, "index.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 })
  return backedUp
}

/** Write then rename, so an interrupted run never leaves a truncated file under a content name. */
async function writePrivate(path: string, content: Buffer): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    const handle = await open(tmp, "w", 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}
