import { AsyncLocalStorage } from "node:async_hooks"
import { spawn, type ChildProcess } from "node:child_process"

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  /** `true` only when `ExecOptions.timeoutMs` expired and the child was killed. */
  timedOut?: true
}

/**
 * Ambient cancellation for every child spawned inside {@link withExecDeadline}.
 * A sweep that classifies one worktree runs dozens of `git`/`gh` children
 * through helpers that take no signal of their own; binding one deadline to
 * the whole classification lets a timeout kill all of them (and stop the
 * in-process walks that poll {@link currentExecDeadline}) without threading a
 * signal through every call site.
 */
const ambientDeadline = new AsyncLocalStorage<AbortSignal>()

/** Run `fn` with `signal` as the default `ExecOptions.signal` of every child it spawns. */
export function withExecDeadline<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return ambientDeadline.run(signal, fn)
}

/** The signal bound by the innermost {@link withExecDeadline}, if any. */
export function currentExecDeadline(): AbortSignal | undefined {
  return ambientDeadline.getStore()
}

/** Extra `AGENTPROTO_*` (or any) vars, merged onto `process.env` for the child. */
export interface ExecOptions {
  env?: Record<string, string>
  /**
   * Cancels the child. When given, the child is spawned as the leader of its
   * own process group (POSIX), and an abort signals the WHOLE group, so a
   * `sh -c "pnpm install"` takes its `pnpm` and every worker underneath it
   * down too instead of orphaning them. SIGTERM first, SIGKILL after
   * {@link killGraceMs}. Already-aborted signals reject before spawning.
   * The promise still resolves (with the child's real exit code) once the
   * tree is gone; callers decide what an aborted run means.
   */
  signal?: AbortSignal
  /** Grace between SIGTERM and SIGKILL on abort. Default 5000ms. */
  killGraceMs?: number
  /**
   * Kill the child's tree once this many ms have passed (same SIGTERM then
   * SIGKILL as an abort). The promise resolves with `timedOut: true`, the
   * killed child's exit code, and a note appended to stderr, so callers that
   * already treat a non-zero exit as failure need no extra branch.
   */
  timeoutMs?: number
  /** Live tap on the child's output: called with every stdout/stderr chunk as
   *  it arrives (the full text is still collected into the result). A throwing
   *  observer is swallowed: it must never break the run it watches. */
  onOutput?: (text: string, stream: "stdout" | "stderr") => void
  /**
   * When set, the child's stdin is a pipe this value is written to (then
   * closed) instead of /dev/null — for the few git plumbing commands that
   * read a `--stdin` batch. A write/close error (EPIPE) is swallowed: the
   * child may legitimately have consumed everything and exited before this
   * side finished closing (e.g. git's early `--stdin` status exits).
   */
  stdin?: string
}

/** Collect a child's output into the result strings, tapping `opts.onOutput`. */
function collectOutput(child: ChildProcess, opts: ExecOptions): () => { stdout: string; stderr: string } {
  let stdout = ""
  let stderr = ""
  const tap = (text: string, stream: "stdout" | "stderr"): void => {
    if (!opts.onOutput) return
    try {
      opts.onOutput(text, stream)
    } catch {
      // An observer must never break the command.
    }
  }
  // Decode per stream, not per chunk: a chunk can end inside a multi-byte character.
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (text: string) => {
    stdout += text
    tap(text, "stdout")
  })
  child.stderr?.on("data", (text: string) => {
    stderr += text
    tap(text, "stderr")
  })
  return () => ({ stdout, stderr })
}

/** Merge caller-supplied vars onto the inherited env (caller wins). */
function mergedEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  return extra ? { ...process.env, ...extra } : process.env
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error("aborted")
}

/** Signal a child's whole process group (POSIX), else just the child. */
function signalTree(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === "win32") child.kill(sig)
    else process.kill(-child.pid, sig)
  } catch {
    // Group already gone.
  }
}

/**
 * Fold `timeoutMs` and the ambient {@link withExecDeadline} signal into
 * `opts.signal`. Returns the options to spawn with and the timeout signal
 * alone, so the caller can tell a timeout from any other abort.
 */
function withDeadlines(opts: ExecOptions): { opts: ExecOptions; timeout?: AbortSignal } {
  const signals: AbortSignal[] = []
  if (opts.signal) signals.push(opts.signal)
  else {
    const ambient = currentExecDeadline()
    if (ambient) signals.push(ambient)
  }
  const timeout = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined
  if (timeout) signals.push(timeout)
  if (signals.length === 0) return { opts }
  const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals)
  return { opts: { ...opts, signal }, ...(timeout ? { timeout } : {}) }
}

/** The result of a closed child, flagged when its own timeout killed it. */
function settledResult(
  code: number | null,
  output: { stdout: string; stderr: string },
  timeoutMs: number | undefined,
  timeout: AbortSignal | undefined,
): ExecResult {
  if (!timeout?.aborted) return { exitCode: code ?? -1, ...output }
  const note = `timed out after ${timeoutMs}ms`
  return {
    exitCode: code === null || code === 0 ? -1 : code,
    stdout: output.stdout,
    stderr: output.stderr ? `${output.stderr.trimEnd()}\n${note}` : note,
    timedOut: true,
  }
}

/** Wire `opts.signal` to a tree-kill of `child`; returns the detach fn. */
function killOnAbort(child: ChildProcess, opts: ExecOptions): () => void {
  const { signal } = opts
  if (!signal) return () => {}
  let escalation: NodeJS.Timeout | undefined
  const onAbort = (): void => {
    signalTree(child, "SIGTERM")
    escalation = setTimeout(() => signalTree(child, "SIGKILL"), opts.killGraceMs ?? 5000)
    escalation.unref()
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  return () => {
    signal.removeEventListener("abort", onAbort)
    // The leader is dead but a stubborn grandchild may not be: let the
    // escalation fire rather than cancelling it, so nothing outlives an abort.
    if (escalation && !signal.aborted) clearTimeout(escalation)
  }
}

/** Run an argv (no shell — args pass through verbatim, no injection risk). */
export function execArgv(
  command: string,
  args: readonly string[],
  cwd: string,
  callerOpts: ExecOptions = {},
): Promise<ExecResult> {
  const { opts, timeout } = withDeadlines(callerOpts)
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) return reject(abortReason(opts.signal))
    const child = spawn(command, args, {
      cwd,
      shell: false,
      env: mergedEnv(opts.env),
      // stdin is /dev/null unless the caller has a `--stdin` batch to write
      // (opts.stdin): never a TTY, and never a pipe the child could block on
      // by default — a daemon-spawned command must not wait on input it will
      // never get.
      stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      detached: opts.signal !== undefined && process.platform !== "win32",
    })
    if (opts.stdin !== undefined) {
      // Attach the error drain BEFORE the write: the child may consume the
      // whole batch and exit, and this side must not crash on the EPIPE that
      // follows.
      child.stdin?.on("error", () => {})
      child.stdin?.end(opts.stdin)
    }
    const detach = killOnAbort(child, opts)
    const output = collectOutput(child, opts)
    child.on("error", (err) => {
      detach()
      reject(err)
    })
    child.on("close", (code) => {
      detach()
      resolvePromise(settledResult(code, output(), opts.timeoutMs, timeout))
    })
  })
}

/**
 * Run a single command string through a shell. Callers pass `depsCmd` /
 * `gateCmd` / a config `setup` line as a trusted, developer-authored value
 * (the same trust model as a CI job's `script:` line) — not untrusted
 * end-user input. `opts.env` layers `AGENTPROTO_*` vars onto the child.
 */
export function execShell(cmd: string, cwd: string, callerOpts: ExecOptions = {}): Promise<ExecResult> {
  const { opts, timeout } = withDeadlines(callerOpts)
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) return reject(abortReason(opts.signal))
    const child = spawn(cmd, {
      cwd,
      shell: true,
      env: mergedEnv(opts.env),
      // See `execArgv`: stdin is /dev/null, no TTY and nothing to read, so a
      // hook can never hang waiting for input it will never get.
      stdio: ["ignore", "pipe", "pipe"],
      detached: opts.signal !== undefined && process.platform !== "win32",
    })
    const detach = killOnAbort(child, opts)
    const output = collectOutput(child, opts)
    child.on("error", (err) => {
      detach()
      reject(err)
    })
    child.on("close", (code) => {
      detach()
      resolvePromise(settledResult(code, output(), opts.timeoutMs, timeout))
    })
  })
}

export async function execGit(
  repoRoot: string,
  args: readonly string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  // `repoRoot` is the main repo root (resolved via --git-common-dir upstream),
  // which always exists — so it's a safe spawn cwd even mid-archive, when the
  // worktree being torn down has already been removed.
  const result = await execArgv("git", ["-C", repoRoot, ...args], repoRoot, opts)
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`)
  }
  return result
}
