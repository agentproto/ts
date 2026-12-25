import { randomUUID } from "node:crypto"
import { mkdir, copyFile, symlink, lstat, appendFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { implementTool } from "@agentproto/driver"
import { ToolError } from "@agentproto/tool"
import { provisionWorktreeTool } from "../../tools/provision-worktree.tool.js"
import { runSetupCommand } from "../../setup-command.js"
import { execGit } from "../../exec.js"
import { addWorktree } from "../../add-worktree.js"
import { expandGlob } from "../../glob.js"
import { loadConfigFromBase, normalizeHook } from "../../config.js"
import { loadLocalWorktreeConfig, resolveLocalWriteFiles } from "../../local-config.js"
import {
  prepareSourcesFirst,
  prepareWorktreeInBackground,
  type PreparationTask,
} from "../../sources-first.js"
import { cloneEntries } from "../../clone.js"
import { shallowSourceWarning } from "../../shallow-source.js"
import { runSetup, HookError } from "../../lifecycle.js"
import { nonInteractiveEnv } from "../../env.js"
import { ensureSessionEnvFile } from "../../session-env.js"
import { removeWorktreeFast } from "../../fast-remove.js"
import {
  ProvisionCancelledError,
  currentProvisionContext,
  type ProvisionPhase,
  type ProvisionProgress,
} from "../../provision-scheduler.js"
import { createProvisionLeaseKeeper, type ProvisionLeaseKeeper } from "../../provision-lease.js"
import { writeWorktreeMarker } from "../../provenance.js"
import { startProvisionWatchdog, type ProvisionWatchdog } from "../../provision-watchdog.js"

/**
 * A cancelled provisioning is a half-built worktree nobody will ever use:
 * remove the one THIS call created (and its branch) so a killed spawn leaves
 * nothing behind. Best-effort, never throws; a failed (not cancelled)
 * provisioning keeps its worktree for inspection as before.
 */
async function discardCancelledWorktree(repoRoot: string, cwd: string, branch: string): Promise<void> {
  await removeWorktreeFast(repoRoot, cwd, { force: true }).catch(() => {})
  await execGit(repoRoot, ["branch", "-D", branch]).catch(() => {})
}

export const provisionWorktreeBuiltin = implementTool(
  provisionWorktreeTool,
  async ({ input }) => {
    const base = input.base ?? "origin/main"
    const branch = input.branch ?? `wt/${input.slug}`
    const cwd = input.dir ? resolve(input.dir) : resolve(input.repoRoot, "..", "_worktrees", input.slug)

    const ctx = currentProvisionContext()
    const signal = ctx?.signal
    const report = (progress: ProvisionProgress): void => {
      try {
        ctx?.onProgress?.(progress)
      } catch {
        // An observer must never break provisioning.
      }
    }

    try {
      await addWorktree(input.repoRoot, { branch, path: cwd, base }, signal)
    } catch (error) {
      // Cancelled before the worktree existed: the observer still gets its final event.
      if (error instanceof ProvisionCancelledError) report({ kind: "done", outcome: "cancelled" })
      throw error
    }

    // PLAN.md §1.5: the creation marker, written once, right after the
    // worktree exists. Lives in the worktree's own private gitdir, so it
    // dies with `git worktree remove`/`prune` and never shows up in `git
    // status` — colocated with the artifact it describes, not a registry.
    // `createdBySessionId` is omitted: nothing in this codebase threads a
    // session id into `worktree.provision` today (it runs before any
    // session is spawned into the worktree), and recording a guess would be
    // worse than the honest `best-effort` provenance callers already fall
    // back to.
    await writeWorktreeMarker(input.repoRoot, cwd, {
      worktreeId: `wt_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
    })

    // Declarative lifecycle config, read once from the base tree's committed
    // agentproto.json (never the working tree — see config.ts's SECURITY
    // note), and once more from the source checkout's LOCAL, host-owned
    // `.agentproto/worktree.json` (never the working tree of the fresh
    // worktree either — see local-config.ts's doc). Both gated on `runSetup`
    // since that flag is the opt-out for the whole declarative lifecycle, not
    // just the setup/teardown hooks. Loaded here (rather than at each call
    // site) so every caller of this tool — the CLI's `worktree new` and the
    // daemon's spawn-time provisioner alike — picks up a repo's declared
    // defaults automatically, without duplicating the load-and-merge logic
    // per call site. Precedence: explicit tool input > local worktree.json >
    // committed agentproto.json.
    const config = input.runSetup !== false ? await loadConfigFromBase(input.repoRoot, base) : null
    const localConfig =
      input.runSetup !== false ? await loadLocalWorktreeConfig(input.repoRoot) : null
    const linkPaths = input.linkPaths ?? localConfig?.linkPaths ?? config?.worktree?.linkPaths ?? []
    const depsCmd = input.depsCmd ?? localConfig?.depsCmd ?? config?.worktree?.depsCmd
    const copyGlobs = input.copyGlobs ?? localConfig?.copyGlobs ?? []
    const cloneGlobs = input.cloneGlobs ?? localConfig?.cloneGlobs ?? []
    // `copyGlobs`/`cloneGlobs`/`writeFiles` have no committed-agentproto.json
    // equivalent, so their fallback chain stops at the local file.
    const writeFiles = input.writeFiles ?? resolveLocalWriteFiles(localConfig?.writeFiles, input.slug)

    // Symlink gitignored, expensive-to-recreate trees from the host repo into
    // the worktree BEFORE depsCmd, so a workspace whose graph spans gitignored
    // dirs (sibling repos, node_modules) resolves without a full reinstall.
    for (const rel of linkPaths) {
      const target = resolve(input.repoRoot, rel)
      const dest = join(cwd, rel)
      // A fresh worktree shouldn't already carry a gitignored path; if it does
      // (a tracked dir, or a re-run), leave it untouched rather than clobber.
      const existing = await lstat(dest).catch(() => null)
      if (existing) continue
      await mkdir(dirname(dest), { recursive: true })
      await symlink(target, dest, "dir")
    }

    // Write generated, worktree-specific config BEFORE depsCmd, so a tool it
    // invokes (e.g. a package manager) sees it on first run.
    for (const file of writeFiles) {
      const dest = join(cwd, file.path)
      await mkdir(dirname(dest), { recursive: true })
      if (file.mode === "append") {
        await appendFile(dest, file.content)
        // Mark skip-worktree so this worktree-local tweak to a (likely)
        // tracked file never shows up as a modification the caller could
        // accidentally commit. Best-effort: a no-op path (never tracked to
        // begin with) makes `update-index --skip-worktree` fail — that's
        // fine, there's nothing to hide from `git status` for it anyway.
        await execGit(cwd, ["update-index", "--skip-worktree", file.path]).catch(() => {})
      } else {
        const existing = await lstat(dest).catch(() => null)
        if (existing) continue
        await writeFile(dest, file.content)
      }
    }

    // Everything from here on is the HEAVY segment (clone, deps, copy, setup
    // hooks): it takes one slot from the daemon-wide scheduler so a burst of
    // spawns cannot run a dozen package-manager installs against one store at
    // once. The cheap prep above stays outside the slot. A run with nothing
    // heavy to do never queues.

    const shallowWarning = await shallowSourceWarning(input.repoRoot)
    if (shallowWarning) {
      const notice = `[worktree] ${shallowWarning}`
      const line = `${notice}\n`
      console.warn(notice)
      try {
        ctx?.onOutput?.(line, "stderr")
      } catch {
        // An observer must never break provisioning.
      }
      if (input.setupLogPath) {
        await mkdir(dirname(input.setupLogPath), { recursive: true }).catch(() => {})
        await appendFile(input.setupLogPath, line).catch(() => {
          // Best-effort: log persistence must not fail provisioning.
        })
      }
    }
    const hasSetup = config ? normalizeHook(config.worktree?.setup).length > 0 : false
    const firstHeavy: ProvisionPhase | null =
      cloneGlobs.length > 0
        ? "clone"
        : depsCmd
          ? "deps"
          : copyGlobs.length > 0
            ? "copy"
            : hasSetup
              ? "setup"
              : null

    async function copyEntries(copySignal?: AbortSignal): Promise<void> {
      for (const pattern of copyGlobs) {
        const matches = await expandGlob(input.repoRoot, pattern)
        for (const rel of matches) {
          if (copySignal?.aborted) throw new ProvisionCancelledError()
          const dest = join(cwd, rel)
          await mkdir(dirname(dest), { recursive: true })
          await copyFile(join(input.repoRoot, rel), dest)
        }
      }
    }

    const sourcesFirst =
      ctx?.onSourcesReady && ctx.adapter && localConfig?.sourcesFirst?.adapters.includes(ctx.adapter)
        ? localConfig.sourcesFirst
        : undefined
    const sourcesFirstCtx = sourcesFirst ? ctx : undefined
    const sourcesFirstBlocker =
      depsCmd || cloneGlobs.length > 0
        ? "dependency or clone settings are configured"
        : hasSetup && !sourcesFirst?.replaceSetup
          ? "the repo commits worktree.setup hooks and sourcesFirst.replaceSetup is not set"
          : undefined
    if (sourcesFirst && sourcesFirstBlocker) {
      const notice = `[worktree] sourcesFirst ignored: ${sourcesFirstBlocker}; using the regular provisioning path.`
      console.warn(notice)
      try {
        ctx?.onOutput?.(notice + "\n", "stderr")
      } catch {
        // An observer must never break provisioning.
      }
    }
    if (sourcesFirst && sourcesFirstCtx && !sourcesFirstBlocker) {
      try {
        await copyEntries(signal)
        const preparation = await prepareSourcesFirst(sourcesFirst, {
          cwd,
          repoRoot: input.repoRoot,
          ...(input.setupLogPath ? { logPath: input.setupLogPath } : {}),
        }, sourcesFirstCtx)
        signal?.throwIfAborted()
        sourcesFirstCtx.onSourcesReady?.(preparation)
        report({ kind: "done", outcome: "ok" })
        return { cwd, branch }
      } catch (error) {
        report({ kind: "done", outcome: signal?.aborted ? "cancelled" : "failed" })
        if (signal?.aborted) await discardCancelledWorktree(input.repoRoot, cwd, branch)
        throw error
      }
    }

    if (firstHeavy === null) {
      report({ kind: "done", outcome: "ok" })
      return { cwd, branch }
    }

    // Sources are ready as soon as cheap prep finishes. Callers that can
    // surface a background preparation (the daemon's session spawn) get the
    // worktree now; clone/deps/copy/setup run in the background and report
    // through the existing WorktreePreparation vocabulary. A failed install
    // is `deps: failed` on an otherwise usable worktree, never a failed
    // provisioning.
    if (ctx?.onSourcesReady) {
      const backgroundCtx = ctx
      const regularSetup = config && hasSetup ? config : undefined
      let activeStep: ProvisionPhase = firstHeavy
      const tasks: PreparationTask[] = [
        {
          capability: "deps",
          phase: firstHeavy,
          watched: true,
          run: async ({ signal: runSignal, onOutput, admission, enterPhase }) => {
            if (cloneGlobs.length > 0) {
              activeStep = "clone"
              enterPhase("clone", false)
              report({ kind: "phase", phase: "clone" })
              try {
                await cloneEntries(input.repoRoot, cwd, cloneGlobs, runSignal)
              } catch (err) {
                if (err instanceof ProvisionCancelledError) throw err
                throw new Error(
                  `cloneGlobs failed: ${err instanceof Error ? err.message : String(err)}`,
                )
              }
            }
            if (depsCmd) {
              activeStep = "deps"
              enterPhase("deps", true)
              report({ kind: "phase", phase: "deps" })
              const result = await runSetupCommand(depsCmd, cwd, {
                env: {
                  ...nonInteractiveEnv(process.env, backgroundCtx.env),
                  ...(backgroundCtx.env ?? {}),
                },
                onOutput,
                signal: runSignal,
                onBeforeRun: admission.onBeforeRun,
                onAdmissionWait: admission.onAdmissionWait,
                onAdmissionAdmitted: admission.onAdmissionAdmitted,
              })
              if (runSignal.aborted) throw new ProvisionCancelledError()
              if (result.exitCode !== 0) {
                throw new Error(
                  `depsCmd '${depsCmd}' failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
                )
              }
            }
            if (copyGlobs.length > 0) {
              activeStep = "copy"
              enterPhase("copy", false)
              report({ kind: "phase", phase: "copy" })
              await copyEntries(runSignal)
            }
          },
        },
      ]
      if (regularSetup) {
        tasks.push({
          capability: null,
          phase: "setup",
          watched: true,
          run: async ({ signal: runSignal, onOutput, admission, enterPhase }) => {
            activeStep = "setup"
            enterPhase("setup", true)
            report({ kind: "phase", phase: "setup" })
            const sessionEnvFile = await ensureSessionEnvFile(cwd).catch(() => undefined)
            await runSetup(
              regularSetup,
              {
                sourceCheckoutPath: input.repoRoot,
                worktreePath: cwd,
                branchName: branch,
                ...(sessionEnvFile ? { sessionEnvFile } : {}),
              },
              {
                ...(input.setupLogPath ? { logPath: input.setupLogPath } : {}),
                ...(input.retrySetupOnFailure ? { retryOnFailure: true } : {}),
                ...(backgroundCtx.env ? { env: backgroundCtx.env } : {}),
                onOutput,
                signal: runSignal,
                onBeforeRun: admission.onBeforeRun,
                onAdmissionWait: admission.onAdmissionWait,
                onAdmissionAdmitted: admission.onAdmissionAdmitted,
              },
            )
          },
        })
      }
      const retry = "pousse ta branche et lis la CI, ou relance la préparation dans ce worktree."
      try {
        signal?.throwIfAborted()
        const preparation = await prepareWorktreeInBackground({
          cwd,
          repoRoot: input.repoRoot,
          context: backgroundCtx,
          ...(input.setupLogPath ? { logPath: input.setupLogPath } : {}),
          initialState: { sources: "ready", deps: "queued", typescript: "queued" },
          tasks,
          describeFailure: (reason, state) => {
            if (state.deps === "cancelled" || state.typescript === "cancelled") return reason
            switch (activeStep) {
              case "deps":
                return `Les sources sont prêtes, mais l'installation des dépendances a échoué (${reason}) : pousse ta branche et lis la CI, ou relance l'installation dans ce worktree.`
              case "clone":
                return `Les sources sont prêtes, mais le clonage des entrées cloneGlobs a échoué (${reason}) : ${retry}`
              case "copy":
                return `Les sources sont prêtes, mais la copie des entrées copyGlobs a échoué (${reason}) : ${retry}`
              case "setup":
                return `Les sources sont prêtes, mais les hooks worktree.setup ont échoué (${reason}) : ${retry}`
              default:
                return `Les sources sont prêtes, mais la préparation du worktree a échoué (${reason}) : ${retry}`
            }
          },
        })
        signal?.throwIfAborted()
        backgroundCtx.onSourcesReady?.(preparation)
        report({ kind: "done", outcome: "ok" })
        return { cwd, branch }
      } catch (error) {
        report({ kind: "done", outcome: signal?.aborted ? "cancelled" : "failed" })
        if (signal?.aborted) await discardCancelledWorktree(input.repoRoot, cwd, branch)
        throw error
      }
    }

    let phase: ProvisionPhase = firstHeavy
    let keeper: ProvisionLeaseKeeper | undefined
    // Boot bounds (stall + hard cap). Armed only once the heavy segment really
    // runs, so time spent queued behind other provisionings never counts. The
    // watchdog's signal is merged with the caller's: either one tree-kills the
    // running deps/setup process via the existing abort path.
    let watchdog: ProvisionWatchdog | undefined
    let runSignal = signal
    const forwardOutput = (text: string, stream: "stdout" | "stderr"): void => {
      try {
        ctx?.onOutput?.(text, stream)
      } catch {
        // An observer must never break provisioning.
      }
    }
    const onOutput = (text: string, stream: "stdout" | "stderr"): void => {
      watchdog?.output(text)
      forwardOutput(text, stream)
    }
    const queuedAt = performance.now()
    // Send a single structured line to the provisioning output stream. The
    // session registry tails this stream into the starting session's transcript.
    const alert = setTimeout(() => {
      forwardOutput(JSON.stringify({
        kind: "provision_slow",
        phase,
        state: keeper?.held ? "running" : "queued",
        elapsedMs: Math.round(performance.now() - queuedAt),
      }) + "\n", "stderr")
    }, 300_000)
    alert.unref()
    try {
      keeper = createProvisionLeaseKeeper({
        repoKey: resolve(input.repoRoot),
        ...(ctx?.callerKey ? { callerKey: ctx.callerKey } : {}),
        ...(signal ? { signal } : {}),
        onQueued: (position) => report({ kind: "queued", position, phase: firstHeavy }),
      })
      const admission = {
        onBeforeRun: () => keeper!.acquire(),
        onAdmissionWait: () => keeper!.onAdmissionWait(),
        onAdmissionAdmitted: () => keeper!.onAdmissionAdmitted(),
      }
      await keeper.acquire()
      if (signal?.aborted) throw new ProvisionCancelledError()
      if ((ctx?.stallTimeoutMs ?? 0) > 0 || (ctx?.maxMs ?? 0) > 0) {
        watchdog = startProvisionWatchdog({
          stallTimeoutMs: ctx?.stallTimeoutMs ?? 0,
          maxMs: ctx?.maxMs ?? 0,
          ...(input.setupLogPath ? { logPath: input.setupLogPath } : {}),
        })
        runSignal = signal ? AbortSignal.any([signal, watchdog.signal]) : watchdog.signal
      }
      report({ kind: "started", phase })

      // Clone gitignored, expensive-to-recreate trees (e.g. node_modules) from
      // the source checkout BEFORE depsCmd, same ordering reasoning as
      // linkPaths/writeFiles above — except a clone is an independent,
      // writable copy (copy-on-write where the filesystem supports it), not a
      // symlink, so depsCmd can freely mutate it without touching the source
      // checkout, and a subsequent install becomes a quick verify/repair
      // rather than a full reinstall.
      if (cloneGlobs.length > 0) {
        phase = "clone"
        watchdog?.phase(phase, false)
        report({ kind: "phase", phase })
        try {
          await cloneEntries(input.repoRoot, cwd, cloneGlobs, runSignal)
        } catch (err) {
          if (err instanceof ProvisionCancelledError) throw err
          throw new ToolError({
            code: "execution_failed",
            message: `cloneGlobs failed: ${err instanceof Error ? err.message : String(err)}`,
          })
        }
      }

      if (depsCmd) {
        phase = "deps"
        watchdog?.phase(phase, true)
        report({ kind: "phase", phase })
        // The install runs without a TTY: `pnpm`/`npm` would otherwise ABORT
        // with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` instead of
        // purging a stale modules dir (2026-10-21 incident); see
        // `nonInteractiveEnv`.
        const result = await runSetupCommand(depsCmd, cwd, {
          env: { ...nonInteractiveEnv(process.env, ctx?.env), ...(ctx?.env ?? {}) },
          onOutput,
          ...(runSignal ? { signal: runSignal } : {}),
          ...admission,
        })
        // A killed install exits non-zero; that is a cancellation, not a failure.
        if (runSignal?.aborted) throw new ProvisionCancelledError()
        if (result.exitCode !== 0) {
          throw new ToolError({
            code: "execution_failed",
            message: `depsCmd '${depsCmd}' failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
          })
        }
      }

      if (copyGlobs.length > 0) {
        phase = "copy"
        watchdog?.phase(phase, false)
        report({ kind: "phase", phase })
        await copyEntries(runSignal)
      }

      // Declarative lifecycle: run the repo's committed `agentproto.json` setup
      // hooks in the fresh worktree. `config` was already loaded above (same
      // `runSetup` gate) — reused here rather than re-reading the base tree.
      if (config && hasSetup) {
        phase = "setup"
        watchdog?.phase(phase, true)
        report({ kind: "phase", phase })
        try {
          // Per-worktree session env file (`session-env.ts`): created (dir +
          // empty file) BEFORE the hooks run, and its path handed to every
          // hook in AGENTPROTO_SESSION_ENV_FILE (see `hookEnv`'s ctx), so a
          // hook can append vars every later command in this worktree will
          // inherit. Best-effort: a file-ensure failure must not fail the
          // provisioning; the hooks then run without the var, as before.
          const sessionEnvFile = await ensureSessionEnvFile(cwd).catch(() => undefined)
          await runSetup(
            config,
            {
              sourceCheckoutPath: input.repoRoot,
              worktreePath: cwd,
              branchName: branch,
              ...(sessionEnvFile ? { sessionEnvFile } : {}),
            },
            {
              ...(input.setupLogPath ? { logPath: input.setupLogPath } : {}),
              ...(input.retrySetupOnFailure ? { retryOnFailure: true } : {}),
              ...(ctx?.env ? { env: ctx.env } : {}),
              onOutput,
              ...(runSignal ? { signal: runSignal } : {}),
              ...admission,
            },
          )
        } catch (err) {
          if (err instanceof HookError) {
            throw new ToolError({ code: "execution_failed", message: err.message })
          }
          throw err
        }
      }
    } catch (err) {
      // A tripped bound surfaces as a plain failure (the worktree is kept for
      // inspection, like any failed setup), unless the caller cancelled too.
      const timeout = signal?.aborted ? undefined : watchdog?.tripped()
      if (timeout) {
        report({ kind: "done", outcome: "failed" })
        throw new ToolError({ code: "execution_failed", message: timeout.message })
      }
      const cancelled = err instanceof ProvisionCancelledError
      report({ kind: "done", outcome: cancelled ? "cancelled" : "failed" })
      if (cancelled) await discardCancelledWorktree(input.repoRoot, cwd, branch)
      throw err
    } finally {
      clearTimeout(alert)
      watchdog?.stop()
      keeper?.release()
    }

    report({ kind: "done", outcome: "ok" })
    return { cwd, branch }
  },
)
