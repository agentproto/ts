import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execShell, type ExecOptions, type ExecResult } from "./exec.js"

/** Run a setup command with a refusal record shared by all its guard shims. */
export async function runSetupCommand(
  command: string,
  cwd: string,
  options: ExecOptions,
): Promise<ExecResult & { admissionDenied?: true }> {
  const directory = await mkdtemp(join(tmpdir(), "worktree-admission-"))
  const file = join(directory, "result.jsonl")
  try {
    await writeFile(file, "", { mode: 0o600 })
    const result = await execShell(command, cwd, {
      ...options,
      env: { ...options.env, AGENTPROTO_WORKTREE_ADMISSION_RESULT: file },
    })
    const refusal = await readFile(file, "utf8")
    if (!refusal) return result
    return {
      ...result,
      exitCode: result.exitCode || 1,
      admissionDenied: true,
      stderr: result.stderr + "\nCommand admission refused: " + refusal,
    }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
