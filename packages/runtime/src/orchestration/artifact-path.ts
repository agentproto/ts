import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute, relative, sep } from "node:path"

/** Whether a relative path climbs out of its base: exactly `..` or `../…`, never a name that merely starts with two dots. */
function climbs(rel: string): boolean {
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)
}

/** Whether `file` is, by its written path alone, inside `workspace` (no filesystem access). */
export function lexicallyWithin(workspace: string, file: string): boolean {
  return !climbs(relative(workspace, file))
}

/** Whether `file` names a symlink, dangling or not (it is not followed). */
export async function isSymlink(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isSymbolicLink()
  } catch {
    return false
  }
}

/** Whether `file` (a path inside a run's workspace, joined from a declared path) really stays inside `workspace`, symlinks included. */
export async function withinWorkspace(workspace: string, file: string): Promise<boolean> {
  try {
    const rel = relative(await realpath(workspace), await realpath(file))
    return rel !== "" && !climbs(rel)
  } catch {
    return false
  }
}

/**
 * What a declared artifact file is, for a run whose workspace is `workspace`: `ok` (a file that really stays inside), `missing` (plainly gone,
 * with everything that leads to it inside the workspace) or `refused`. One answer for every escape: a path that climbs out, a link that
 * leaves (its target there or not), a link that dangles, a parent directory that is a link leaving the workspace (the file behind it there or not).
 */
export async function judgeArtifactFile(workspace: string, file: string): Promise<"ok" | "missing" | "refused"> {
  if (!lexicallyWithin(workspace, file)) return "refused"
  let root: string
  try {
    root = await realpath(workspace)
  } catch {
    return "missing"
  }
  try {
    const rel = relative(root, await realpath(file))
    return rel !== "" && !climbs(rel) ? "ok" : "refused"
  } catch { /* not there, or a link whose target is not there: judged below */ }
  if (await isSymlink(file)) return "refused"
  // Plainly absent: the real path of the nearest parent that exists decides, so a linked parent that leaves is refused, not missing.
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try {
      return climbs(relative(root, await realpath(dir))) ? "refused" : "missing"
    } catch {
      if (dirname(dir) === dir) return "missing"
    }
  }
}
