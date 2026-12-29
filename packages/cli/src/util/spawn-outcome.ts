/**
 * Shared child-process outcome handling for CLI spawn sites.
 *
 * Node's `exit` event reports `(code, signal)`: a process killed by a signal
 * has `code === null`. Callers that collapse that to `code ?? 0` turn an
 * OOM-killed npm/build child into a fake success. This module preserves the
 * signal, maps it to the conventional 128+signal status (SIGKILL -> 137), and
 * formats the one user-facing diagnosis shared by the install/build verbs.
 */

import { spawn } from "node:child_process"
import { constants, freemem } from "node:os"

export interface SpawnOutcome {
  /** Exit code, or null when the child was terminated by a signal. */
  readonly code: number | null
  /** Terminating signal, or null when the child exited with a code. */
  readonly signal: NodeJS.Signals | null
}

export interface KilledBySignal {
  readonly signal: NodeJS.Signals
  readonly status: number
  readonly likelyOom: boolean
}

export function exitOutcome(
  code: number | null | undefined,
  signal: NodeJS.Signals | null | undefined,
): SpawnOutcome {
  return { code: code ?? null, signal: signal ?? null }
}

function signalStatus(signal: NodeJS.Signals): number {
  const numbers = constants.signals as Record<string, number | undefined>
  const n = numbers[signal]
  return 128 + (typeof n === "number" ? n : 0)
}

/** Exit status to return/print: the real code, or 128+signal (SIGKILL=137). */
export function exitStatus(outcome: SpawnOutcome): number {
  if (outcome.signal !== null) return signalStatus(outcome.signal)
  return outcome.code ?? 0
}

/** Normalize either a terminating signal or a bare status 137 to a kill. */
export function killedBySignal(outcome: SpawnOutcome): KilledBySignal | null {
  if (outcome.signal !== null) {
    const status = outcome.code ?? signalStatus(outcome.signal)
    return {
      signal: outcome.signal,
      status,
      likelyOom: outcome.signal === "SIGKILL",
    }
  }
  if (outcome.code === 137) {
    return { signal: "SIGKILL", status: 137, likelyOom: true }
  }
  return null
}

/**
 * The shared failure line for a child killed by a signal (SIGKILL/137 gets
 * the likely-OOM diagnosis, current machine free memory and next steps).
 * Returns null for an ordinary exit that this helper does not own.
 */
export function killedChildMessage(opts: {
  /** What was killed, e.g. "npm" or "'pnpm run build'". */
  label: string
  outcome: SpawnOutcome
  /** The command to re-run, e.g. "npm i -g @openai/codex". */
  command: string
  /** Injectable for tests; defaults to `os.freemem()`. */
  freeMemoryMb?: number
}): string | null {
  const killed = killedBySignal(opts.outcome)
  if (!killed) return null
  const freeMemoryMb =
    opts.freeMemoryMb ?? Math.round(freemem() / (1024 * 1024))
  const status =
    opts.outcome.signal === null ? `, status ${killed.status}` : ""
  const why = killed.likelyOom ? ", most likely out of memory" : ""
  const next = killed.likelyOom
    ? `Stop the daemon or use a larger machine, then run: ${opts.command}`
    : `Re-run: ${opts.command}`
  return (
    `${opts.label} was killed (signal ${killed.signal}${status})${why}; ` +
    `this machine has ${freeMemoryMb} MB free. ${next}\n`
  )
}

/** Spawn with inherited stdio and report the real (code, signal) outcome. */
export function spawnInheritOutcome(
  cmd: string,
  argv: readonly string[],
  opts: { cwd?: string; stdio?: "inherit" | "ignore"; env?: NodeJS.ProcessEnv } = {},
): Promise<SpawnOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, [...argv], {
      stdio: opts.stdio ?? "inherit",
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
    })
    child.once("error", rejectPromise)
    child.once("exit", (code, signal) => {
      resolvePromise(exitOutcome(code, signal))
    })
  })
}
