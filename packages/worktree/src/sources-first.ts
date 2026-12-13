import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { execGit, execShell, withExecDeadline } from "./exec.js"
import { nonInteractiveEnv } from "./env.js"
import { provisionScheduler, type ProvisionRunContext } from "./provision-scheduler.js"
import { startProvisionWatchdog } from "./provision-watchdog.js"
import type { LocalWorktreeConfig } from "./local-config.js"

// Mirrored by `WorktreePreparationState` / `WorktreePreparation` in
// `@agentproto/runtime` (`git/isolation.ts`): the packages do not depend on
// each other, so keep the shapes identical.
type Capability = "deps" | "typescript"
type Status = "queued" | "running" | "ready" | "failed" | "cancelled"

export interface WorktreePreparationState {
  sources: "ready"
  deps: Status
  typescript: Status
  message?: string
}

export interface WorktreePreparation {
  state: WorktreePreparationState
  start(signal: AbortSignal, report: (state: WorktreePreparationState) => void): void
}

/** Preparations still running, by worktree path; each entry settles when its background phases end. */
const unsettled = new Map<string, Promise<void>>()

/** Longest wait for a cancelled preparation to stop. */
const SETTLE_TIMEOUT_MS = 60_000

/** Resolves once no background preparation is running in `cwd` (at once when none is). */
export async function settledWorktreePreparation(cwd: string): Promise<void> {
  const key = resolve(cwd)
  const pending = unsettled.get(key)
  if (!pending) return
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<void>(done => {
    timer = setTimeout(() => {
      console.warn(`[worktree] preparation in ${cwd} still running ${SETTLE_TIMEOUT_MS} ms after cancellation`)
      done()
    }, SETTLE_TIMEOUT_MS)
    timer.unref()
  })
  try {
    await Promise.race([pending, expired])
  } finally {
    clearTimeout(timer)
  }
}

async function preparationPath(cwd: string): Promise<string> {
  const gitDir = await execGit(cwd, ["rev-parse", "--absolute-git-dir"])
  return join(gitDir.stdout.trim(), "agentproto-preparation.json")
}

export async function waitForWorktreePreparation(
  cwd: string,
  capability: Capability,
  timeoutMs = 30 * 60 * 1000,
): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const path = await withExecDeadline(signal, () => preparationPath(cwd))
    while (true) {
      const raw = await readFile(path, { encoding: "utf8", signal }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error("No worktree preparation is recorded for this worktree.")
        }
        throw error
      })
      const { state, pid } = JSON.parse(raw) as { state: WorktreePreparationState; pid: number }
      signal.throwIfAborted()
      if (state[capability] === "ready") return
      if (state[capability] === "failed" || state[capability] === "cancelled") {
        throw new Error(state.message ?? `Worktree preparation ${state[capability]}`)
      }
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid preparation owner")
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") {
          throw new Error("Worktree preparation was interrupted")
        }
      }
      await delay(250, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
    throw new Error(
      `Timed out waiting for ${capability} after ${timeoutMs} ms. Check the session's worktreePreparation status and setup log before running dependent commands.`,
    )
  }
}

export async function prepareSourcesFirst(
  recipe: NonNullable<LocalWorktreeConfig["sourcesFirst"]>,
  input: { cwd: string; repoRoot: string; logPath?: string },
  context: ProvisionRunContext,
): Promise<WorktreePreparation> {
  const path = await preparationPath(input.cwd)
  const admissionDir = await mkdtemp(path + ".admission-")
  const env = {
    ...nonInteractiveEnv(process.env, context.env),
    ...context.env,
  }
  async function run(command: string, phase: string, watchdog: ReturnType<typeof startProvisionWatchdog>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    // Each command gets a file it can write to refuse itself; a non-empty file fails the phase.
    const admissionPath = join(admissionDir, phase)
    await writeFile(admissionPath, "", { mode: 0o600, flag: "wx" })
    signal.throwIfAborted()
    const result = await execShell(command, input.cwd, {
      env: { ...env, AGENTPROTO_WORKTREE_ADMISSION_RESULT: admissionPath },
      signal,
      onOutput: (text, stream) => {
        watchdog.output(text)
        context.onOutput?.(text, stream)
      },
    })
    if (input.logPath) {
      await mkdir(dirname(input.logPath), { recursive: true })
      await appendFile(input.logPath, result.stdout + result.stderr, { mode: 0o600 }).catch(() => {})
    }
    signal.throwIfAborted()
    if ((await readFile(admissionPath, "utf8")).trim()) {
      throw new Error(`${phase}: command admission denied`)
    }
    if (result.exitCode !== 0) throw new Error(`${phase}: command exited with ${result.exitCode}`)
  }

  const sourceWatchdog = startProvisionWatchdog({
    stallTimeoutMs: context.stallTimeoutMs ?? 0,
    maxMs: context.maxMs ?? 0,
  })
  try {
    sourceWatchdog.phase("setup", true)
    await run(recipe.sourcesCmd, "sources", sourceWatchdog, context.signal
      ? AbortSignal.any([context.signal, sourceWatchdog.signal])
      : sourceWatchdog.signal)
  } catch (error) {
    await rm(admissionDir, { recursive: true, force: true })
    const timeout = sourceWatchdog.tripped()
    throw timeout && !context.signal?.aborted ? new Error(timeout.message) : error
  } finally {
    sourceWatchdog.stop()
  }

  const state: WorktreePreparationState = { sources: "ready", deps: "queued", typescript: "queued" }
  const key = resolve(input.cwd)
  async function persist(): Promise<void> {
    await writeFile(path + ".tmp", JSON.stringify({ state, pid: process.pid }), { mode: 0o600 })
    await rename(path + ".tmp", path)
  }
  await persist()

  let started = false
  return {
    state,
    start(signal, report) {
      if (started) return
      started = true
      // Registered only once the phases really run, so a preparation that is
      // never started leaves nothing for an exit to wait on.
      let settle = (): void => {}
      unsettled.set(key, new Promise<void>(done => { settle = done }))
      const publish = async (): Promise<void> => {
        await persist()
        report({ ...state })
      }
      void (async () => {
        let watchdog: ReturnType<typeof startProvisionWatchdog> | undefined
        let lease: Awaited<ReturnType<typeof provisionScheduler.acquire>> | undefined
        try {
          report({ ...state })
          watchdog = startProvisionWatchdog({
            stallTimeoutMs: context.stallTimeoutMs ?? 0,
            maxMs: context.maxMs ?? 0,
          })
          watchdog.phase("deps", false)
          const runSignal = AbortSignal.any([signal, watchdog.signal])
          lease = await provisionScheduler.acquire({
            repoKey: input.repoRoot,
            signal: runSignal,
            ...(context.callerKey ? { callerKey: context.callerKey } : {}),
          })
          for (const [capability, command] of [
            ["deps", recipe.depsCmd],
            ["typescript", recipe.typescriptCmd],
          ] as const) {
            runSignal.throwIfAborted()
            state[capability] = "running"
            await publish()
            watchdog.phase(capability === "deps" ? "deps" : "setup", true)
            await run(command, capability, watchdog, runSignal)
            state[capability] = "ready"
            try {
              await persist()
            } catch (error) {
              state[capability] = "failed"
              throw error
            }
            report({ ...state })
          }
        } catch (error) {
          const outcome = signal.aborted ? "cancelled" : "failed"
          if (state.deps !== "ready") state.deps = outcome
          if (state.typescript !== "ready") state.typescript = outcome
          state.message = watchdog?.tripped()?.message ??
            (error instanceof Error ? error.message : String(error))
          report({ ...state })
          await persist()
        } finally {
          watchdog?.stop()
          lease?.release()
          await rm(admissionDir, { recursive: true, force: true })
          unsettled.delete(key)
          settle()
        }
      })().catch(error => console.warn("[worktree] could not publish preparation state", error))
    },
  }
}
