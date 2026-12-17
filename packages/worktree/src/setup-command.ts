import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execShell, type ExecOptions, type ExecResult } from "./exec.js"
import {
  WORKTREE_ADMISSION_GATE_ENV,
  WORKTREE_ADMISSION_RESULT_ENV,
  WORKTREE_ADMISSION_STATUS_ENV,
  watchAdmissionStatus,
  type AdmissionWaitHooks,
} from "./admission-wait.js"

export interface SetupCommandOptions extends ExecOptions, AdmissionWaitHooks {}

/** Run a setup command with a refusal record shared by all its guard shims. */
export async function runSetupCommand(
  command: string,
  cwd: string,
  input: SetupCommandOptions,
): Promise<ExecResult & { admissionDenied?: true }> {
  const { onAdmissionWait, onAdmissionAdmitted, onBeforeRun, ...options } = input
  const directory = await mkdtemp(join(tmpdir(), "worktree-admission-"))
  const file = join(directory, "result.jsonl")
  const statusFile = join(directory, "status.jsonl")
  const gateFile = join(directory, "gate")
  const watch = onAdmissionWait || onAdmissionAdmitted
    ? watchAdmissionStatus({
        statusPath: statusFile,
        gatePath: gateFile,
        hooks: {
          ...(onBeforeRun ? { onBeforeRun } : {}),
          ...(onAdmissionWait ? { onAdmissionWait } : {}),
          ...(onAdmissionAdmitted ? { onAdmissionAdmitted } : {}),
        },
      })
    : undefined
  try {
    await writeFile(file, "", { mode: 0o600 })
    if (watch) await writeFile(statusFile, "", { mode: 0o600 })
    await onBeforeRun?.()
    const result = await execShell(command, cwd, {
      ...options,
      env: {
        ...options.env,
        [WORKTREE_ADMISSION_RESULT_ENV]: file,
        ...(watch
          ? {
              [WORKTREE_ADMISSION_STATUS_ENV]: statusFile,
              [WORKTREE_ADMISSION_GATE_ENV]: gateFile,
            }
          : {}),
      },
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
    watch?.close()
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
