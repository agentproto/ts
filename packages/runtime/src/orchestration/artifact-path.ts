import { realpath } from "node:fs/promises"
import { isAbsolute, relative } from "node:path"

/** Whether `file` (a path inside a run's workspace, joined from a declared path) really stays inside `workspace`, symlinks included. */
export async function withinWorkspace(workspace: string, file: string): Promise<boolean> {
  try {
    const rel = relative(await realpath(workspace), await realpath(file))
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
  } catch {
    return false
  }
}
