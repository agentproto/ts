import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"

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
