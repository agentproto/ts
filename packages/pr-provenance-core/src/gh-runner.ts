/**
 * The single factory of `gh` runners in the daemon.
 *
 * Every daemon call to the GitHub CLI goes through `runGh` / `createGhRunner`,
 * which label the call with its caller and charge it to the `EgressMeter` in
 * the bucket of its sub-command. A guard test fails if a package spawns `gh`
 * directly anywhere else.
 */
import { execFile } from "node:child_process"
import { classifyGhArgs } from "./gh-buckets.js"
import { sharedEgressMeter, type EgressMeter, type ProviderBucketUsage } from "./egress-meter.js"

export const GH_SOURCE = "github"

export interface RunGhOptions {
  /** Who is calling (`sentinel:webhook`, `review`, `pr-outcome`, ...). Required. */
  caller: string
  cwd?: string
  env?: Record<string, string>
  /** Written to stdin then closed (keeps secrets out of argv). */
  input?: string
  timeoutMs?: number
  /** Aborts the child. */
  signal?: AbortSignal
  maxBuffer?: number
  meter?: EgressMeter
}

export interface RunGhResult {
  exitCode: number
  stdout: string
  stderr: string
  /** `ENOENT` when `gh` is not installed. */
  errorCode?: string
  /** Error message when the process could not run or exited non-zero. */
  errorMessage?: string
}

/** Run `gh <args>`, count it, never throw. */
export function runGh(args: readonly string[], opts: RunGhOptions): Promise<RunGhResult> {
  const meter = opts.meter ?? sharedEgressMeter()
  const { command, bucket } = classifyGhArgs(args)
  return new Promise(resolve => {
    const child = execFile(
      "gh",
      [...args],
      {
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 30_000,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      },
      (err, stdout, stderr) => {
        const errno = err as (NodeJS.ErrnoException & { code?: string | number }) | null
        const exitCode = err ? (typeof errno?.code === "number" ? errno.code : 1) : 0
        // A missing binary never reached GitHub: do not charge it.
        if (errno?.code !== "ENOENT") {
          meter.record({ source: GH_SOURCE, caller: opts.caller, bucket, command, status: err ? "error" : "ok" })
        }
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          ...(err ? { errorMessage: err.message } : {}),
          ...(typeof errno?.code === "string" ? { errorCode: errno.code } : {}),
        })
      },
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

export type LabeledGhRunner = (args: readonly string[], opts?: { input?: string }) => Promise<string>

/**
 * Factory: a `GhRunner` labeled with `caller`. Resolves stdout; rejects with
 * `onError(result, args)` (callers map to their own error type) or a plain
 * Error. A superset of the narrower runner types in use (extra `opts` is
 * optional).
 */
export function createGhRunner(
  caller: string,
  mapError?: (r: RunGhResult, args: readonly string[]) => Error,
): LabeledGhRunner {
  return async (args, opts) => {
    const r = await runGh(args, { caller, ...(opts?.input !== undefined ? { input: opts.input } : {}) })
    if (r.errorMessage !== undefined) {
      throw mapError ? mapError(r, args) : new Error(`gh ${args.join(" ")} failed: ${(r.stderr || r.errorMessage).trim()}`)
    }
    return r.stdout
  }
}

interface RateLimitResources {
  resources?: Record<string, { limit?: number; used?: number; reset?: number }>
}

/** One reconciliation pass: `gh api rate_limit` (free) folded into the meter.
 *  `signal` aborts the `gh` child (the pass then reports false). */
export async function reconcileGhRateLimit(
  meter: EgressMeter = sharedEgressMeter(),
  now = Date.now(),
  signal?: AbortSignal,
): Promise<boolean> {
  const r = await runGh(["api", "rate_limit"], {
    caller: "egress:reconcile",
    meter,
    timeoutMs: 15_000,
    ...(signal ? { signal } : {}),
  })
  if (signal?.aborted) return false
  if (r.errorMessage !== undefined) return false
  let parsed: RateLimitResources
  try {
    parsed = JSON.parse(r.stdout) as RateLimitResources
  } catch {
    return false
  }
  const buckets: Record<string, ProviderBucketUsage> = {}
  for (const [name, v] of Object.entries(parsed.resources ?? {})) {
    if (typeof v?.used === "number" && typeof v.limit === "number" && typeof v.reset === "number") {
      buckets[name] = { used: v.used, limit: v.limit, resetAt: v.reset * 1000 }
    }
  }
  meter.reconcile(GH_SOURCE, buckets, now)
  return true
}

/** Start the 5-minute reconciliation loop. Returns a stop function that
 *  clears the loop, aborts a `gh` call still in flight and resolves once that
 *  child has exited: a `gh` process outliving its daemon keeps writing under
 *  `$HOME` (its own state files) after the caller thinks everything stopped.
 *  The abort normally ends the child at once; one that ignores it is still
 *  bounded by the call's 15 s timeout, so stop() can take that long at worst. */
export function startGhReconciler(
  opts: { intervalMs?: number; meter?: EgressMeter } = {},
): () => Promise<void> {
  const abort = new AbortController()
  const inFlight = new Set<Promise<unknown>>()
  const tick = (): void => {
    if (abort.signal.aborted) return
    const run = reconcileGhRateLimit(opts.meter, Date.now(), abort.signal).catch(() => undefined)
    inFlight.add(run)
    void run.finally(() => inFlight.delete(run))
  }
  tick()
  const t = setInterval(tick, opts.intervalMs ?? 5 * 60_000)
  t.unref?.()
  return async () => {
    clearInterval(t)
    abort.abort()
    await Promise.all([...inFlight])
  }
}
