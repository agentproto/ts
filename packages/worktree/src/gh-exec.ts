import { currentExecDeadline, execArgv, type ExecOptions, type ExecResult } from "./exec.js"

/**
 * The one place this package spawns `gh`. The daemon replaces the executor
 * with its counting, caller-labelled runner (`setGhExecutor`) so forge calls
 * are charged to the egress meter; standalone CLI use keeps the plain default.
 */
export type GhExecutor = (args: readonly string[], cwd: string, opts?: ExecOptions) => Promise<ExecResult>

const plain: GhExecutor = (args, cwd, opts) => execArgv("gh", args, cwd, opts)
let current: GhExecutor = plain

export function setGhExecutor(fn: GhExecutor | undefined): void {
  current = fn ?? plain
}

/**
 * Spawn `gh` through the current executor. A call made inside
 * `withExecDeadline` gets that deadline as its signal when it carries none of
 * its own, so a swapped-in executor (which never reads the ambient store)
 * still cancels with the rest of the classification.
 */
export const execGh: GhExecutor = (args, cwd, opts) => {
  const ambient = opts?.signal ? undefined : currentExecDeadline()
  return current(args, cwd, ambient ? { ...opts, signal: ambient } : opts)
}
