/**
 * Cross-cutting filesystem/UX helpers shared by every skill-install
 * handler (flat-dir / claude-plugin / desktop-bundle) and by the
 * `install-skill.ts` orchestrator.
 */

import { cp, lstat, mkdir, readdir, realpath, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { createInterface } from "node:readline"
import { spawn } from "node:child_process"

/** Check if a path exists (as dir, file, or symlink). */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    // Also check for broken symlinks (stat follows, lstat doesn't)
    try {
      await lstat(p)
      return true
    } catch {
      return false
    }
  }
}

/** True when `p` exists and is itself a symlink (valid or broken). */
export async function isSymlink(p: string): Promise<boolean> {
  const st = await lstat(p).catch(() => null)
  return st?.isSymbolicLink() ?? false
}

/**
 * Replace `dest` with a fresh copy of the directory `src`. Removes any existing
 * file/dir at `dest` first, so a type mismatch (an old *file* where a directory
 * now goes) can't trip `fs.cp`'s ERR_FS_CP_DIR_TO_NON_DIR, and a stale prior
 * version is fully replaced rather than merged. Callers MUST handle a symlink
 * `dest` (a deliberate dev link) before calling this — `rm` would drop the link.
 */
export async function freshCopyDir(src: string, dest: string): Promise<void> {
  await rm(dest, { recursive: true, force: true })
  await mkdir(dirname(dest), { recursive: true })
  await cp(src, dest, { recursive: true })
}

/** Prompt the user on stdin: "Skill X already exists in Y. Overwrite? [y/N]" */
export async function promptOverwrite(
  label: string,
  name: string,
): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  const answer = await new Promise<string>((resolvePromise) => {
    rl.question(
      `Skill "${name}" already exists in ${label}. Overwrite? [y/N] `,
      (a: string) => resolvePromise(a),
    )
  })

  rl.close()
  return answer.toLowerCase() === "y" || answer.toLowerCase() === "yes"
}

export function spawnInherit(
  cmd: string,
  argv: string[],
  opts?: { cwd?: string },
): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, argv, { stdio: "inherit", cwd: opts?.cwd })
    child.once("error", reject)
    child.once("exit", (code) => resolvePromise(code ?? 0))
  })
}

// ── install record (what the installer placed in a target) ─────────────

/** File name of the record the installer leaves in a target directory. */
export const INSTALL_RECORD_FILE = ".agentproto-install.json"

/**
 * What an installer placed in a target. `entries` are paths relative to the
 * target directory (a skill directory name for flat-dir, a file path for
 * claude-plugin). Only these are ever removed on a later install.
 */
export interface InstallRecord {
  version: 1
  pack: string | null
  packVersion: string | null
  installedAt: string
  entries: string[]
  /** entry -> identity of the pack that placed it (flat-dir). Pruning only
   *  considers entries owned by the pack being installed. */
  owners?: Record<string, string>
}

/** Read a target's install record. Null when absent or malformed. */
export async function readInstallRecord(dir: string): Promise<InstallRecord | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(dir, INSTALL_RECORD_FILE), "utf8"))
    if (typeof raw !== "object" || raw === null) return null
    const r = raw as Record<string, unknown>
    if (!Array.isArray(r.entries) || !r.entries.every((e) => typeof e === "string")) return null
    return {
      version: 1,
      pack: typeof r.pack === "string" ? r.pack : null,
      packVersion: typeof r.packVersion === "string" ? r.packVersion : null,
      installedAt: typeof r.installedAt === "string" ? r.installedAt : "",
      entries: r.entries as string[],
      owners:
        typeof r.owners === "object" && r.owners !== null && !Array.isArray(r.owners)
          ? Object.fromEntries(
              Object.entries(r.owners as Record<string, unknown>).filter(
                (kv): kv is [string, string] => typeof kv[1] === "string",
              ),
            )
          : undefined,
    }
  } catch {
    return null
  }
}

export async function writeInstallRecord(dir: string, record: InstallRecord): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, INSTALL_RECORD_FILE), JSON.stringify(record, null, 2) + "\n")
}

/**
 * True when `rel` names something strictly inside `dir` that exists and has no
 * symlink on the way: no `.`/`..`/empty segment, no absolute path, neither the
 * entry nor any ancestor is a link, and the real path of the entry's parent
 * stays under the real path of `dir`. Anything missing is "not safe" (there is
 * nothing to remove).
 */
export async function isSafeToRemove(dir: string, rel: string): Promise<boolean> {
  if (rel.length === 0 || rel.includes("\0") || /^([\\/]|[a-zA-Z]:)/.test(rel)) return false
  const parts = rel.split(/[\\/]/)
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false
  let cur = dir
  for (const part of parts) {
    cur = join(cur, part)
    if (!(await pathExists(cur))) return false
    if (await isSymlink(cur)) return false
  }
  try {
    const realDir = await realpath(dir)
    const realParent = await realpath(dirname(cur))
    return realParent === realDir || realParent.startsWith(realDir + sep)
  } catch {
    return false
  }
}

/**
 * Remove the previously recorded entries that are no longer in `keep`, and
 * nothing else (see `isSafeToRemove`). Directories left empty by the removal
 * are pruned upward, never past `dir`. Returns the entries removed.
 */
export async function removeStaleEntries(
  dir: string,
  previous: readonly string[],
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const removed: string[] = []
  const root = resolve(dir)
  for (const rel of previous) {
    if (keep.has(rel) || !(await isSafeToRemove(dir, rel))) continue
    const abs = join(dir, rel)
    await rm(abs, { recursive: true, force: true })
    removed.push(rel)
    let parent = dirname(abs)
    while (parent !== root && parent.startsWith(root + sep)) {
      try {
        await rmdir(parent) // only succeeds when empty
      } catch {
        break
      }
      parent = dirname(parent)
    }
  }
  return removed
}

/** All files under `root` (relative paths, `/`-separated), minus `filter` rejects. */
export async function listFilesRelative(
  root: string,
  reject: (rel: string) => boolean,
): Promise<string[]> {
  const out: string[] = []
  async function walk(abs: string): Promise<void> {
    for (const e of await readdir(abs, { withFileTypes: true })) {
      const full = join(abs, e.name)
      const rel = relative(root, full).split("\\").join("/")
      if (reject(rel)) continue
      if (e.isDirectory()) await walk(full)
      else out.push(rel)
    }
  }
  await walk(root)
  return out.sort()
}

/**
 * Version of a skill pack directory: `.claude-plugin/plugin.json`, then
 * `package.json`, then `manifest.json`. Null when none declares one.
 */
export async function readPackVersion(packDir: string): Promise<string | null> {
  for (const f of [join(".claude-plugin", "plugin.json"), "package.json", "manifest.json"]) {
    try {
      const j: unknown = JSON.parse(await readFile(join(packDir, f), "utf8"))
      const v = (j as { version?: unknown } | null)?.version
      if (typeof v === "string" && v.length > 0) return v
    } catch {
      /* try the next file */
    }
  }
  return null
}

/** Identity of a pack: `.claude-plugin/plugin.json` name, then `package.json`, then `manifest.json`. */
export async function readPackName(packDir: string): Promise<string | null> {
  for (const f of [join(".claude-plugin", "plugin.json"), "package.json", "manifest.json"]) {
    try {
      const j: unknown = JSON.parse(await readFile(join(packDir, f), "utf8"))
      const v = (j as { name?: unknown } | null)?.name
      if (typeof v === "string" && v.length > 0) return v
    } catch {
      /* try the next file */
    }
  }
  return null
}
