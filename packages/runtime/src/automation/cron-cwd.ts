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
  try {
    return { cwd: resolveCronCommandCwd(workspace, input), outside: false }
  } catch (err) {
    if (!/cwd escapes the workspace/.test(err instanceof Error ? err.message : "")) throw err
  }
  const cwd = isAbsolute(input ?? "") ? normalize(input as string) : normalize(join(workspace, input ?? ""))
  try {
    if (!statSync(realpathSync(cwd)).isDirectory()) throw new Error("not a directory")
  } catch (err) {
    throw new Error(`Invalid command cwd '${cwd}': ${err instanceof Error ? err.message : String(err)}`)
  }
  return { cwd, outside: true }
}

/** True when a command cwd would be refused as a new setting (outside the workspace). */
export function isCronCwdOutsideWorkspace(workspace: string, input: string | undefined): boolean {
  try {
    makeCwdAnchor(workspace)(input)
    return false
  } catch {
    return true
  }
}
