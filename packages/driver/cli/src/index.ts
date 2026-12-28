/**
 * @agentproto/cli — AIP-29 CLI provider specialisation.
 *
 * Wraps a CLI binary as a conformant provider: subprocess spawn,
 * argv templating with `${input.X}` substitution + filters
 * (`default`, `optional`, `flag`), the input on stdin as JSON for a
 * tool that opts in (`metadata.cli.input: stdin`), exit-code → semantic error
 * mapping, JSON / text output parsing.
 *
 * v0.1 covers spawn + argv templating + output parsing.
 * **Sandbox enforcement** (network egress allowlist, fs read/write/deny,
 * exec.spawn, env scrubbing, TTY allocation) is OS-level policy that
 * the host integrates via platform primitives (Linux seccomp, macOS
 * sandbox-exec, container network policy). The bundle DECLARES the
 * sandbox in DRIVER.md frontmatter; v0.2 will wire enforcement.
 *
 * Spec: https://agentproto.sh/docs/aip-29
 */

import { spawn } from "node:child_process"
import {
  defineDriver,
  isReservedHostEnv,
  type ExecuteFn,
  type ImplementsEntry,
  type DriverDefinition,
  type DriverHandle,
} from "@agentproto/driver"

/** AIP-70 registry spec id for this package (`cli/v1`, AIP-29). */
export const SPEC_NAME = "cli/v1" as const

/**
 * How long one call served by a CLI driver may run when neither the call nor the
 * driver says otherwise, in ms.
 *
 * A binary the driver spawns has no deadline of its own: it either answers or it
 * does not, and a call that hangs leaves its caller — an app screen, a workflow
 * step, an agent — waiting with nothing to report. AIP-53's "Call timeout" asks a
 * host for a documented default for exactly that reason, and for no less than a
 * minute, since a tool may legitimately run for minutes.
 *
 * The default sits at the long end of that range rather than at the minute floor,
 * because this driver cannot see the work behind a call nobody bounded. Bundled
 * tools, tools an agent generates through `create_tool`, and third-party tools all
 * arrive here with no `timeout_ms`: a bundled id may not even declare one in its
 * APP.md (AIP-53 keeps that field for `imported:` ids), and `timeout_override_ms`
 * may only narrow (AIP-30), so a short default would cut an install, a build, a
 * download or an index that its author had no way to ask more time for. Thirty
 * minutes is the order this host already uses for a call whose duration nobody
 * bounds (`DETACHABLE_CALL_TIMEOUT_MS` in `@agentproto/runtime`); a tool that knows
 * its work is short narrows it with `timeout_ms`, and that declaration wins here.
 */
export const DEFAULT_CLI_CALL_TIMEOUT_MS = 30 * 60_000

export interface CliDriverDefinition
  extends Omit<DriverDefinition, "kind" | "execute"> {
  kind?: "cli"
  /** Binary name on $PATH, or workspace-relative path. */
  bin: string
  /** Default argv prefix injected before per-tool argv. */
  binArgs?: readonly string[]
  /**
   * Absolute working directory for the spawned subprocess. Unset means
   * "inherit the host process's cwd" — the historical (and, for a
   * standalone TS-authored driver, still correct) behaviour. App-bundled
   * drivers loaded via `@agentproto/app`'s `loadAppBundledTools` get
   * this set to the app root so argv/DRIVER.md-relative paths resolve
   * predictably instead of against whatever directory happens to be
   * running the host.
   */
  cwd?: string
  /** Output parsing convention. */
  output?: {
    defaultFormat?: "text" | "json" | "yaml" | "binary"
    jsonFlag?: string
    jsonFlagArgs?: readonly string[]
    exitCodes?: Record<number, string>
    stream?: "stdout" | "stderr" | "mixed"
    errorStream?: "stdout" | "stderr" | "mixed"
  }
  /** TTY requirement. */
  tty?: { required?: boolean }
  /** Optional sandbox declaration; enforcement is host policy. */
  sandbox?: {
    fs?: { read?: readonly string[]; write?: readonly string[]; deny?: readonly string[] }
    exec?: { allow?: boolean; spawn?: readonly string[] }
    env?: { pass?: readonly string[]; set?: Record<string, string> }
  }
}

/**
 * Define a CLI provider — sugar over defineDriver with kind: cli
 * and an auto-synthesised execute map.
 */
export function defineCliDriver(definition: CliDriverDefinition): DriverHandle {
  const execute: Record<string, ExecuteFn> = {}
  for (const entry of definition.implements) {
    const toolId = normalizeToolId(entry.tool)
    execute[toolId] = createExecuteFn({
      toolId,
      entry,
      bin: definition.bin,
      binArgs: definition.binArgs ?? [],
      output: definition.output ?? {},
      sandbox: definition.sandbox,
      cwd: definition.cwd,
      driverTimeoutMs: definition.timeoutOverrideMs,
    })
  }

  return defineDriver({
    ...definition,
    kind: "cli",
    execute,
    metadata: {
      ...(definition.metadata ?? {}),
      cli: {
        bin: definition.bin,
        binArgs: definition.binArgs,
        output: definition.output,
        tty: definition.tty,
        sandbox: definition.sandbox,
        cwd: definition.cwd,
      },
    },
  })
}

function createExecuteFn(args: {
  toolId: string
  entry: ImplementsEntry
  bin: string
  binArgs: readonly string[]
  output: NonNullable<CliDriverDefinition["output"]>
  sandbox: CliDriverDefinition["sandbox"]
  cwd?: string
  /** The driver's own `timeout_override_ms` (AIP-30), used when a call arrives
   *  without a ceiling of its own. */
  driverTimeoutMs?: number
}): ExecuteFn {
  const meta = (args.entry.metadata ?? {}) as { cli?: PerToolCli }
  const cliMeta = meta.cli ?? {}
  const inputMode = cliMeta.input ?? "argv"
  if (inputMode !== "argv" && inputMode !== "stdin") {
    throw new Error(
      `tool '${args.toolId}': 'metadata.cli.input' must be "argv" or "stdin", got ${JSON.stringify(cliMeta.input)}.`,
    )
  }

  return async ({ input, context, driverCtx, signal, deadlineMs }) => {
    const inputObj = (input ?? {}) as Record<string, unknown>
    const ctxObj = context as Record<string, unknown>
    const provCtx = driverCtx as {
      secrets: Record<string, string>
      hostEnv?: Record<string, string>
      [k: string]: unknown
    }
    void ctxObj

    const argvTemplate = cliMeta.argv ?? []
    const argv = expandArgv(argvTemplate, {
      input: inputObj,
      secrets: provCtx.secrets ?? {},
    })

    const result = await runSubprocess({
      toolId: args.toolId,
      bin: args.bin,
      argv: [...args.binArgs, ...argv],
      env: buildEnv(args.sandbox?.env, provCtx.secrets ?? {}, provCtx.hostEnv),
      cwd: args.cwd,
      signal,
      deadlineMs: deadlineMs ?? args.driverTimeoutMs ?? DEFAULT_CLI_CALL_TIMEOUT_MS,
      stdin: inputMode === "stdin" ? JSON.stringify(input ?? {}) : undefined,
    })

    return parseOutput({
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      output: args.output,
      cliMeta,
    })
  }
}

interface PerToolCli {
  argv?: readonly string[]
  /**
   * How the tool input reaches the subprocess. `argv` (the default): only
   * through the `argv` template; stdin is closed (`ignore`). `stdin`: the
   * whole tool input is also written to the child's stdin as one JSON
   * document, then stdin is closed; `argv` is still expanded as usual. Use
   * it for inputs too large for one argument (the OS refuses a launch with
   * `E2BIG` past about 128 KiB per argument on Linux).
   */
  input?: "argv" | "stdin"
  outputFormat?: "text" | "json" | "yaml" | "binary"
  outputJsonFlag?: readonly string[]
}

interface SubprocessResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** Ceiling on how long to wait, after the direct child's own `exit`, for its
 *  stdio to finish draining before giving up on it — see {@link
 *  runSubprocess}'s doc. The ordinary case (no orphaned grandchild sharing
 *  the pipe) resolves far sooner: as soon as both streams themselves `end`. */
const STDIO_DRAIN_MS = 2_000

/** How long a killed process group gets before an unresponsive survivor is
 *  escalated from SIGTERM to SIGKILL. */
const KILL_GRACE_MS = 2_000

/**
 * Spawn `bin` and resolve once the DIRECT child exits — never wait on the
 * ChildProcess `close` event, which only fires once its stdout/stderr pipes
 * have also closed. A tool that spawns a subprocess of its own (e.g.
 * headless Chrome) with inherited/piped stdio can leave an orphaned
 * grandchild (reparented to pid 1, outside this driver's process tree) still
 * holding the write end of that pipe open long after the direct child — and
 * the tool's own work — has finished; `close` would then never fire and the
 * step would hang indefinitely even though the tool already completed
 * (F45). `exit` only depends on the direct child's own lifetime, so it's the
 * right completion signal; a short drain window afterward still gives any
 * already-in-flight `data` events a chance to land before the streams are
 * torn down.
 *
 * Spawned detached (own process group) so an abort/timeout can kill the
 * WHOLE group — including any orphan sharing it — via `process.kill(-pid)`,
 * not just the direct child (`child.kill()` alone would leave the orphan
 * running, the exact condition that caused F45).
 *
 * `deadlineMs` is the call's own ceiling: once reached, the group is stopped
 * the same way an abort stops it, and the promise rejects with a timeout error
 * naming the tool, the delay and the child's last words. A child that traps
 * SIGTERM only buys itself `KILL_GRACE_MS` before SIGKILL.
 */
async function runSubprocess(args: {
  toolId: string
  bin: string
  argv: readonly string[]
  env: Record<string, string>
  cwd?: string
  signal: AbortSignal
  deadlineMs: number
  /** When set, written to the child's stdin, which is then closed. */
  stdin?: string
}): Promise<SubprocessResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(args.bin, [...args.argv], {
      env: args.env,
      cwd: args.cwd,
      stdio: [args.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
    if (args.stdin !== undefined && child.stdin) {
      // A child that exits without reading all of its stdin makes the write
      // fail with EPIPE; that is its choice, and its exit code tells the
      // outcome, so the write error must not crash the host.
      child.stdin.on("error", () => {})
      child.stdin.end(args.stdin)
    }

    let stdout = ""
    let stderr = ""
    let settled = false
    let stdoutEnded = !child.stdout
    let stderrEnded = !child.stderr
    let exited: { exitCode: number } | undefined
    let drainTimer: NodeJS.Timeout | undefined
    /** Set once the call's own deadline fired: the outcome is a timeout, whatever
     *  exit code the stopped child happens to report. */
    let timedOut = false

    const killGroup = (sig: NodeJS.Signals): void => {
      if (typeof child.pid !== "number") return
      try {
        if (process.platform !== "win32") process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch {
        // Already gone.
      }
    }

    let killTimer: NodeJS.Timeout | undefined
    /** SIGTERM the whole group, then SIGKILL a survivor after the grace. */
    const stopGroup = (): void => {
      killGroup("SIGTERM")
      killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref()
    }
    let deadlineTimer: NodeJS.Timeout | undefined
    let hardTimer: NodeJS.Timeout | undefined
    /** Stop the call as a timeout: the group goes, and the promise settles even if
     *  no `exit` ever reaches it. Idempotent — the caller's ceiling and this call's
     *  own timer can fire in the same tick. */
    const stopAsTimeout = (): void => {
      if (timedOut) return
      timedOut = true
      stopGroup()
      // Above the SIGKILL *and* above the drain, so a child that traps SIGTERM still
      // gets its `exit` event and its pipes read before the call answers with the
      // timeout — its last words are the point of that answer. Still under `runTool`'s
      // own grace (`DEADLINE_STOP_GRACE_MS` in `@agentproto/driver`).
      hardTimer = setTimeout(() => finish(exited ?? { exitCode: 137 }), KILL_GRACE_MS + STDIO_DRAIN_MS)
    }
    const onAbort = () => {
      // `runTool` arms the same ceiling from its side and aborts with a timeout
      // reason when it is reached — possibly a tick before this call's own timer.
      // That is a timeout, not a caller walking away, so it reports as one, with
      // the child's last words; any other abort stays a plain stop.
      if (isTimeoutReason(args.signal.reason)) {
        clearTimeout(deadlineTimer)
        stopAsTimeout()
      } else stopGroup()
    }
    if (args.signal.aborted) onAbort()
    else args.signal.addEventListener("abort", onAbort, { once: true })

    deadlineTimer = setTimeout(stopAsTimeout, args.deadlineMs)

    const finish = (outcome: { exitCode: number } | { error: Error }): void => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      clearTimeout(drainTimer)
      clearTimeout(deadlineTimer)
      clearTimeout(hardTimer)
      args.signal.removeEventListener("abort", onAbort)
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      if ("error" in outcome) reject(new CliDriverError("upstream_error", outcome.error.message))
      else if (timedOut) reject(new CliDriverError("timeout", timeoutMessage(args.toolId, args.deadlineMs, stdout, stderr)))
      else resolve({ exitCode: outcome.exitCode, stdout, stderr })
    }

    // Resolve as soon as the direct child has exited AND both its stdio
    // streams have themselves ended — the ordinary case, settling almost
    // immediately. `drainTimer` (started once `exit` fires) is only a
    // ceiling: an orphaned grandchild still holding the pipe open keeps a
    // stream from ever emitting `end`, so without it this would degrade
    // back into the `close`-shaped hang this function exists to avoid.
    const maybeFinish = (): void => {
      if (exited && stdoutEnded && stderrEnded) finish(exited)
    }

    child.stdout?.on("data", chunk => {
      stdout += chunk.toString()
    })
    child.stdout?.on("end", () => {
      stdoutEnded = true
      maybeFinish()
    })
    child.stderr?.on("data", chunk => {
      stderr += chunk.toString()
    })
    child.stderr?.on("end", () => {
      stderrEnded = true
      maybeFinish()
    })

    child.on("error", err => finish({ error: err }))
    child.on("exit", (code, signal) => {
      exited = { exitCode: code ?? (signal ? 1 : 0) }
      // Same path for a stopped call as for any other: a killed child's last writes
      // may still be in the pipe, and they are exactly what its timeout has to show.
      drainTimer = setTimeout(() => finish(exited!), STDIO_DRAIN_MS).unref()
      maybeFinish()
    })
  })
}

/** How many trailing lines of the child's output an error message carries. */
const TIMEOUT_TAIL_LINES = 5

/** True when an abort was raised by a call's own ceiling rather than by a caller
 *  cancelling it: `runTool` aborts with a `ToolError` of code `timeout`. */
function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === "object" && reason !== null && (reason as { code?: unknown }).code === "timeout"
}

/** Ceiling on that excerpt, in characters: a diagnosis and a stack of context,
 *  never a whole dump. */
const TIMEOUT_TAIL_MAX = 600

/**
 * The error a call that ran past its ceiling reports: the tool, the delay, what
 * the child last wrote, and the one declaration that lifts the ceiling — so the
 * caller can tell a hang from a slow job without reading the daemon's logs
 * (AIP-53 "Call timeout", §3), and an author whose tool is genuinely long learns
 * where to say so instead of guessing. stderr keeps priority as the diagnosing
 * channel; stdout is what some binaries use instead.
 */
function timeoutMessage(toolId: string, deadlineMs: number, stdout: string, stderr: string): string {
  const head = `tool '${toolId}' timed out after ${deadlineMs} ms; the command and its children were stopped`
  const hint = `declare 'timeout_ms' on the tool to let it run longer`
  const tail = lastLines(stderr.trim() ? stderr : stdout)
  return tail ? `${head}. ${hint}. Last output:\n${tail}` : `${head}. ${hint}, and it wrote nothing.`
}

/** The last few non-empty lines of `text`, capped: the part of a long dump that
 *  says what the child was doing when it stopped. */
function lastLines(text: string): string {
  const lines = text.split("\n").map(l => l.trimEnd()).filter(l => l.trim() !== "")
  if (lines.length === 0) return ""
  const tail = lines.slice(-TIMEOUT_TAIL_LINES).join("\n")
  return tail.length > TIMEOUT_TAIL_MAX ? `…${tail.slice(-TIMEOUT_TAIL_MAX)}` : tail
}

function parseOutput(args: {
  exitCode: number
  stdout: string
  stderr: string
  output: NonNullable<CliDriverDefinition["output"]>
  cliMeta: PerToolCli
}): unknown {
  const exitCodes = args.output.exitCodes ?? { 0: "ok" }
  const semantic = exitCodes[args.exitCode]

  if (semantic === "ok" || (args.exitCode === 0 && !semantic)) {
    const format = args.cliMeta.outputFormat ?? args.output.defaultFormat ?? "text"
    if (format === "json") {
      try {
        return JSON.parse(args.stdout)
      } catch (err) {
        throw new CliDriverError(
          "output_parse_failed",
          `JSON parse failed: ${(err as Error).message}`
        )
      }
    }
    return args.stdout
  }

  // Failure only: what the call has to say for itself. stderr first, its
  // usual channel, then stdout — a binary that reports "not found" or a usage
  // line there exits non-zero with nothing on stderr. Built after the success
  // return, so a large successful stdout is never trimmed for nothing.
  const detail = args.stderr.trim() || stdoutExcerpt(args.stdout)
  if (semantic === "auth_required") {
    throw new CliDriverError("auth_required", detail || "auth required")
  }
  if (semantic === "rate_limited" || semantic === "rate-limited") {
    throw new CliDriverError("rate_limited", detail || "rate limited", true)
  }
  throw new CliDriverError(
    semantic ?? "upstream_error",
    detail || `exit code ${args.exitCode}`,
    args.exitCode >= 500
  )
}

/** Ceiling on the `stdout` excerpt carried by an error message: enough for
 *  the CLI's own diagnosis (a usage line, a JSON error body), never a whole
 *  dump. */
const STDOUT_EXCERPT_MAX = 600

/** The subprocess's `stdout`, trimmed and capped, for an error message. A
 *  failing binary often explains itself there and leaves stderr empty —
 *  `exit code 3` alone tells neither the caller nor the model what went
 *  wrong. No secret scrubbing here: this package has none on `stderr`
 *  either (only `@agentproto/driver-http` redacts, and it is not a
 *  dependency), so the excerpt is no more revealing than what the driver
 *  already surfaces. */
function stdoutExcerpt(stdout: string): string {
  const trimmed = stdout.trim()
  if (!trimmed) return ""
  return trimmed.length > STDOUT_EXCERPT_MAX
    ? `${trimmed.slice(0, STDOUT_EXCERPT_MAX)}… [truncated, ${trimmed.length} chars]`
    : trimmed
}

class CliDriverError extends Error {
  code: string
  retryable?: boolean
  constructor(code: string, message: string, retryable?: boolean) {
    super(message)
    this.name = "CliDriverError"
    this.code = code
    this.retryable = retryable
  }
}

/** Expand argv template tokens against input + secrets. */
export function expandArgv(
  template: readonly string[],
  vars: { input: Record<string, unknown>; secrets: Record<string, string> }
): string[] {
  const out: string[] = []
  for (const token of template) {
    const expanded = expandToken(token, vars)
    if (expanded === SKIP_TOKEN) continue
    if (Array.isArray(expanded)) out.push(...expanded.map(String))
    else if (expanded !== undefined) out.push(String(expanded))
  }
  return out
}

const SKIP_TOKEN = Symbol("skip")

function expandToken(
  token: string,
  vars: { input: Record<string, unknown>; secrets: Record<string, string> }
): unknown {
  // Simple substitution.
  const single = token.match(/^\$\{(input|secrets)\.([\w.]+)\}$/)
  if (single) {
    const [, scope, path] = single
    const value = resolvePath(vars[scope as "input" | "secrets"], path!)
    return value === undefined ? SKIP_TOKEN : value
  }
  // Filter syntax: ${input.X | filter(args)}
  const filtered = token.match(/^\$\{(input|secrets)\.([\w.]+)\s*\|\s*(\w+)\(([^)]*)\)\}$/)
  if (filtered) {
    const [, scope, path, filter, argRaw] = filtered
    const value = resolvePath(vars[scope as "input" | "secrets"], path!)
    return applyFilter(filter!, value, argRaw!.trim(), token)
  }
  // Multi-substitution / literal mix.
  return token.replace(
    /\$\{(input|secrets)\.([\w.]+)\}/g,
    (_m, scope: string, path: string) => {
      const v = resolvePath(vars[scope as "input" | "secrets"], path)
      return v === undefined || v === null ? "" : String(v)
    }
  )
}

function applyFilter(
  filter: string,
  value: unknown,
  arg: string,
  originalToken: string
): unknown {
  switch (filter) {
    case "default":
      return value !== undefined && value !== null ? value : stripQuotes(arg)
    case "optional":
      // ${input.X | optional('--flag', input.X)}
      // When X is set, emit [arg-flag, X]; when not, skip.
      if (value === undefined || value === null) return SKIP_TOKEN
      // arg is "'--flag', input.X" — we crudely take the first quoted token as the flag.
      const flagMatch = arg.match(/^['"](.+?)['"]/)
      const flag = flagMatch ? flagMatch[1]! : arg.split(",")[0]!.trim()
      return [flag, String(value)]
    case "flag":
      // ${input.X | flag('--draft')} — append flag when X is truthy.
      if (!value) return SKIP_TOKEN
      return stripQuotes(arg)
    case "json":
      return JSON.stringify(value)
    default:
      // Unknown filter — fall through to substitution.
      void originalToken
      return value === undefined ? "" : String(value)
  }
}

function stripQuotes(s: string): string {
  const t = s.trim()
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1)
  }
  return t
}

function resolvePath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key]
    return undefined
  }, obj)
}

function buildEnv(
  envConfig: NonNullable<CliDriverDefinition["sandbox"]>["env"] | undefined,
  secrets: Record<string, string>,
  hostEnv?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  // Pass through declared env vars from host, but never a variable only the host sets for a call: it comes from `hostEnv` or is absent.
  for (const key of envConfig?.pass ?? []) {
    if (process.env[key] !== undefined && !isReservedHostEnv(key)) out[key] = process.env[key]!
  }
  // Host-provided non-secret env wins over the daemon's, declared names only.
  for (const key of envConfig?.pass ?? []) {
    if (hostEnv?.[key] !== undefined) out[key] = hostEnv[key]!
  }
  // Inject resolved secrets that match passed env names.
  for (const key of envConfig?.pass ?? []) {
    if (secrets[key] !== undefined && !isReservedHostEnv(key)) out[key] = secrets[key]!
  }
  // Apply forced env from sandbox.env.set, except a reserved name: the host's value for the call (or none) stands.
  for (const [k, v] of Object.entries(envConfig?.set ?? {})) {
    if (isReservedHostEnv(k)) continue
    out[k] = v
  }
  return out
}

function normalizeToolId(ref: string): string {
  let s = ref.trim()
  if (s.startsWith("./")) s = s.slice(2)
  if (s.endsWith("/TOOL.md")) s = s.slice(0, -"/TOOL.md".length)
  if (s.startsWith("tools/")) s = s.slice("tools/".length)
  const lastSlash = s.lastIndexOf("/")
  return lastSlash === -1 ? s : s.slice(lastSlash + 1)
}

export { CliDriverError }
