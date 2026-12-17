import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { execGit, withExecDeadline } from "./exec.js"
import { nonInteractiveEnv } from "./env.js"
import { runSetupCommand } from "./setup-command.js"
import type { AdmissionWaitHooks } from "./admission-wait.js"
import { createProvisionLeaseKeeper } from "./provision-lease.js"
import type { ProvisionPhase, ProvisionRunContext } from "./provision-scheduler.js"
import { startProvisionWatchdog, type ProvisionWatchdog } from "./provision-watchdog.js"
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

export interface PreparationTaskControls {
  signal: AbortSignal
  onOutput: (text: string, stream: "stdout" | "stderr") => void
  admission: Required<Pick<AdmissionWaitHooks, "onBeforeRun" | "onAdmissionWait" | "onAdmissionAdmitted">>
  enterPhase: (phase: ProvisionPhase, watched: boolean) => void
}

export interface PreparationTask {
  /** Capability reported in the preparation state; `null` for a follow-up
   *  phase (e.g. `worktree.setup` hooks after deps are ready) that reports no
   *  separate capability. */
  capability: Capability | null
  phase: ProvisionPhase
  watched: boolean
  run: (controls: PreparationTaskControls) => Promise<void>
}

export interface PrepareWorktreeOptions {
  cwd: string
  repoRoot: string
  context: ProvisionRunContext
  logPath?: string
  initialState: WorktreePreparationState
  tasks: readonly PreparationTask[]
  describeFailure?: (reason: string, state: WorktreePreparationState) => string
  /** Cleanup after the background phases settle (best-effort). */
  cleanup?: () => Promise<void>
}

/**
 * Shared background-preparation machinery for both the opted-in phased
 * `sourcesFirst` recipe and the regular worktree setup path. Persists the
 * existing {@link WorktreePreparationState} vocabulary in the worktree's
 * gitdir, runs every task under one provisioning-slot lease, and drops that
 * lease while a guarded command waits for admission.
 */
export async function prepareWorktreeInBackground(
  input: PrepareWorktreeOptions,
): Promise<WorktreePreparation> {
  const path = await preparationPath(input.cwd)
  const state = input.initialState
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
      const isCancelled = (): boolean => signal.aborted || input.context.signal?.aborted === true
      // Registered only once the phases really run, so a preparation that is
      // never started leaves nothing for an exit to wait on.
      let settle = (): void => {}
      unsettled.set(key, new Promise<void>(done => { settle = done }))
      const publish = async (): Promise<void> => {
        await persist()
        report({ ...state })
      }
      void (async () => {
        let watchdog: ProvisionWatchdog | undefined
        let keeper: ReturnType<typeof createProvisionLeaseKeeper> | undefined
        try {
          report({ ...state })
          watchdog = startProvisionWatchdog({
            stallTimeoutMs: input.context.stallTimeoutMs ?? 0,
            maxMs: input.context.maxMs ?? 0,
            ...(input.logPath ? { logPath: input.logPath } : {}),
          })
          // The stall clock is armed by the first watched phase() call, once
          // a provisioning slot is actually held; queued time is bounded only
          // by maxMs, which names the first task's phase when it trips.
          watchdog.pause(input.tasks[0]?.phase)
          const runSignal = AbortSignal.any([
            signal,
            watchdog.signal,
            ...(input.context.signal ? [input.context.signal] : []),
          ])
          keeper = createProvisionLeaseKeeper({
            repoKey: input.repoRoot,
            signal: runSignal,
            ...(input.context.callerKey ? { callerKey: input.context.callerKey } : {}),
          })
          const admission = {
            onBeforeRun: () => keeper!.acquire(),
            onAdmissionWait: () => keeper!.onAdmissionWait(),
            onAdmissionAdmitted: () => keeper!.onAdmissionAdmitted(),
          }
          const enterPhase = (phase: ProvisionPhase, watched: boolean): void => {
            watchdog!.phase(phase, watched)
          }
          await keeper.acquire()
          for (const task of input.tasks) {
            runSignal.throwIfAborted()
            if (task.capability) {
              state[task.capability] = "running"
              await publish()
            }
            watchdog.phase(task.phase, task.watched)
            await task.run({
              signal: runSignal,
              onOutput: (text, stream) => {
                watchdog!.output(text)
                input.context.onOutput?.(text, stream)
              },
              admission,
              enterPhase,
            })
            if (task.capability) {
              state[task.capability] = "ready"
              try {
                await persist()
              } catch (error) {
                state[task.capability] = "failed"
                throw error
              }
              report({ ...state })
            }
          }
          // Capabilities with no explicit task in this path (typescript for a
          // plain worktree.setup/depsCmd provisioning) are satisfied once the
          // heavy phases finish, so `worktree wait --for typescript` resolves.
          // For regular provisioning `typescript` is also the catch-all
          // follow-up capability: a failing worktree.setup task (declared with
          // `capability: null`) marks it failed while deps stays ready, and
          // @agentproto/worktree's describeFailure names hooks worktree.setup
          // in state.message.
          let changed = false
          for (const capability of ["deps", "typescript"] as const) {
            if (state[capability] === "queued") {
              state[capability] = "ready"
              changed = true
            }
          }
          if (changed) {
            try {
              await persist()
              report({ ...state })
            } catch (error) {
              const outcome = isCancelled() ? "cancelled" : "failed"
              for (const capability of ["deps", "typescript"] as const) {
                if (state[capability] !== "ready") state[capability] = outcome
              }
              const reason = watchdog.tripped()?.message ??
                (error instanceof Error ? error.message : String(error))
              state.message = input.describeFailure ? input.describeFailure(reason, state) : reason
              report({ ...state })
            }
          }
        } catch (error) {
          const outcome = isCancelled() ? "cancelled" : "failed"
          if (state.deps !== "ready") state.deps = outcome
          if (state.typescript !== "ready") state.typescript = outcome
          const reason = watchdog?.tripped()?.message ??
            (error instanceof Error ? error.message : String(error))
          state.message = input.describeFailure ? input.describeFailure(reason, state) : reason
          report({ ...state })
          await persist().catch(() => {})
        } finally {
          watchdog?.stop()
          keeper?.release()
          await input.cleanup?.().catch(() => {})
          unsettled.delete(key)
          settle()
        }
      })().catch(error => console.warn("[worktree] could not publish preparation state", error))
    },
  }
}

export async function prepareSourcesFirst(
  recipe: NonNullable<LocalWorktreeConfig["sourcesFirst"]>,
  input: { cwd: string; repoRoot: string; logPath?: string },
  context: ProvisionRunContext,
): Promise<WorktreePreparation> {
  const env = {
    ...nonInteractiveEnv(process.env, context.env),
    ...context.env,
  }
  async function run(
    command: string,
    phase: string,
    signal: AbortSignal,
    onOutput: (text: string, stream: "stdout" | "stderr") => void,
    hooks?: AdmissionWaitHooks,
  ): Promise<void> {
    signal.throwIfAborted()
    const result = await runSetupCommand(command, input.cwd, {
      env,
      signal,
      ...(hooks ?? {}),
      onOutput,
    })
    if (input.logPath) {
      await mkdir(dirname(input.logPath), { recursive: true })
      await appendFile(input.logPath, result.stdout + result.stderr, { mode: 0o600 }).catch(() => {})
    }
    signal.throwIfAborted()
    if (result.admissionDenied) {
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
    await run(
      recipe.sourcesCmd,
      "sources",
      context.signal
        ? AbortSignal.any([context.signal, sourceWatchdog.signal])
        : sourceWatchdog.signal,
      (text, stream) => {
        sourceWatchdog.output(text)
        context.onOutput?.(text, stream)
      },
    )
  } catch (error) {
    const timeout = sourceWatchdog.tripped()
    throw timeout && !context.signal?.aborted ? new Error(timeout.message) : error
  } finally {
    sourceWatchdog.stop()
  }

  return prepareWorktreeInBackground({
    cwd: input.cwd,
    repoRoot: input.repoRoot,
    context,
    ...(input.logPath ? { logPath: input.logPath } : {}),
    initialState: { sources: "ready", deps: "queued", typescript: "queued" },
    describeFailure: (reason, state) =>
      state.deps === "cancelled" || state.typescript === "cancelled"
        ? reason
        : `Les sources sont prêtes, mais la préparation des dépendances ou du build TypeScript a échoué (${reason}) : pousse ta branche et lis la CI, ou relance la préparation dans ce worktree.`,
    tasks: [
      {
        capability: "deps",
        phase: "deps",
        watched: true,
        run: ({ signal, onOutput, admission }) =>
          run(recipe.depsCmd, "deps", signal, onOutput, {
            onBeforeRun: admission.onBeforeRun,
            onAdmissionWait: admission.onAdmissionWait,
            onAdmissionAdmitted: admission.onAdmissionAdmitted,
          }),
      },
      {
        capability: "typescript",
        phase: "setup",
        watched: true,
        run: ({ signal, onOutput, admission }) =>
          run(recipe.typescriptCmd, "typescript", signal, onOutput, {
            onBeforeRun: admission.onBeforeRun,
            onAdmissionWait: admission.onAdmissionWait,
            onAdmissionAdmitted: admission.onAdmissionAdmitted,
          }),
      },
    ],
  })
}
