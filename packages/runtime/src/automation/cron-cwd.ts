import { realpathSync, statSync } from "node:fs"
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
