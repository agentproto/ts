import { realpathSync, statSync } from "node:fs"
import { isAbsolute, join, normalize } from "node:path"
import { makeCwdAnchor } from "../command-tools.js"

/** Resolve a local command cwd and check that symlinks keep it in the workspace. */
export function resolveCronCommandCwd(workspace: string, input: string | undefined): string {
  const cwd = makeCwdAnchor(workspace)(input)
  let realCwd: string
  try {
    realCwd = realpathSync(cwd)
    if (!statSync(realCwd).isDirectory()) throw new Error("not a directory")
  } catch (err) {
    throw new Error(`Invalid command cwd '${cwd}': ${err instanceof Error ? err.message : String(err)}`)
  }
  makeCwdAnchor(realpathSync(workspace))(realCwd)
  return cwd
}

/**
 * The cwd of a command job that is already stored, at fire time. A job saved
 * before the workspace check existed may point outside the workspace; it keeps
 * running (only create and update refuse a new outside cwd). The folder must
 * still exist. `outside` tells the caller to say so in the log.
 */
export function resolveStoredCronCommandCwd(
  workspace: string,
  input: string | undefined,
): { cwd: string; outside: boolean } {
  // Only a folder that is outside the workspace by its own path is let through.
  // A path inside the workspace is always checked in full, symlinks included.
  if (!isCronCwdLexicallyOutside(workspace, input)) {
    return { cwd: resolveCronCommandCwd(workspace, input), outside: false }
  }
  const cwd = isAbsolute(input ?? "") ? normalize(input as string) : normalize(join(workspace, input ?? ""))
  try {
    if (!statSync(realpathSync(cwd)).isDirectory()) throw new Error("not a directory")
  } catch (err) {
    throw new Error(`Invalid command cwd '${cwd}': ${err instanceof Error ? err.message : String(err)}`)
  }
  return { cwd, outside: true }
}

/**
 * True when a command cwd is outside the workspace, by its path or through a
 * symlink (what create and update refuse as a new setting).
 */
export function isCronCwdOutsideWorkspace(workspace: string, input: string | undefined): boolean {
  try {
    resolveCronCommandCwd(workspace, input)
    return false
  } catch (err) {
    return err instanceof Error && /cwd escapes the workspace/.test(err.message)
  }
}

/** True when the path itself (before any symlink) is outside the workspace. */
export function isCronCwdLexicallyOutside(workspace: string, input: string | undefined): boolean {
  try {
    makeCwdAnchor(workspace)(input)
    return false
  } catch {
    return true
  }
}
