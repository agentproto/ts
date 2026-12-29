/**
 * A login followed without a terminal.
 *
 * `agentproto auth reauth` runs a vendor's login CLI attached to a terminal.
 * This runs the same CLI, unmodified, with its output captured, and turns it
 * into an operation with steps a client can poll: a link and a code to show,
 * a wait, then succeeded, expired, cancelled or failed. The per-vendor part is
 * the {@link ReauthAdapter}'s `headless` plan; the check of the resulting login
 * is the adapter's own `verify`, shared with the terminal flow.
 *
 * What leaves this module:
 *  - never the CLI's raw output, only the link and code read out of it while
 *    they are useful, and messages written here or by the adapter;
 *  - never the code a person brings back: it goes to the CLI's stdin and is not
 *    kept, returned or quoted in an error;
 *  - never a token: the vendor CLI stores its login itself, and nothing here
 *    reads that store except through the adapter's `inspect`.
 * Operations live in memory only: a daemon restart forgets them.
 */

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { resolveCodexHome } from "./codex-login.js"
import { getAuthProfile } from "./profile-store.js"
import {
  findReauthAdapter,
  listReauthAdapters,
  type HeadlessLoginPlan,
  type LoginFailure,
  type LoginPrompt,
  type ParentAccountInfo,
  type ReauthAdapter,
  type ReauthTarget,
  type StagedLogin,
} from "./reauth.js"

export type LoginOperationState =
  /** the vendor CLI is starting; nothing to show yet */
  | "starting"
  /** `prompt` says what the person has to do */
  | "waiting"
  /** the code brought back was handed to the vendor CLI, which checks it */
  | "confirming"
  /** the vendor CLI is done; the stored login is being checked */
  | "verifying"
  | "succeeded"
  | "expired"
  | "cancelled"
  | "failed"

export interface LoginOperationResult {
  /** Who is connected, as far as the provider's login says it. */
  account: { id?: string; label?: string }
  /** Expiry of the stored login, ISO-8601; null when none is recorded. */
  loginExpiresAt: string | null
  checked: string[]
  notChecked: string[]
  sideEffects: string[]
}

/** The operation as any client sees it. Carries no token. */
export interface LoginOperationView {
  id: string
  source: string
  displayName: string
  /** The profile being logged in again, when the target was one. */
  profile?: string
  /** The Codex login home, when the target has its own. */
  codexHome?: string
  state: LoginOperationState
  /** Present only while `waiting`. */
  prompt?: LoginPrompt
  startedAt: string
  updatedAt: string
  /** When the prompt stops being valid. */
  expiresAt?: string
  /** Set after the program was started again: any code shown before no longer works. */
  notice?: string
  error?: LoginFailure
  result?: LoginOperationResult
}

export type LoginOperationErrorCode =
  | "unknown_target"
  | "invalid_target"
  | "headless_unsupported"
  | "login_exists"
  | "login_in_progress"
  | "too_many_logins"
  | "not_found"
  | "input_not_expected"
  | "invalid_input"

/** A login that could not be started, or an operation that does not exist. */
export class LoginOperationError extends Error {
  constructor(
    readonly code: LoginOperationErrorCode,
    message: string,
    /** The operation already running for the same login, for `login_in_progress`. */
    readonly operationId?: string,
  ) {
    super(message)
  }
}

/** The slice of a child process the engine needs. */
export interface LoginChild {
  onOutput(listener: (text: string) => void): void
  /** Once, when the process and its output are finished, or it never started. */
  onEnd(listener: (end: { exitCode: number | null } | { error: NodeJS.ErrnoException }) => void): void
  /** One line on its stdin, for a plan with `readInput`. */
  write?(line: string): void
  kill(signal: "SIGTERM" | "SIGKILL"): void
}

export interface LoginOperationsDeps {
  spawn?: (plan: HeadlessLoginPlan) => LoginChild
  now?: () => number
  /** Wait before the program is started again after a network failure. */
  retryDelayMs?: number
}

const MAX_ACTIVE = 5
const MAX_KEPT = 20
const KEEP_FINISHED_MS = 60 * 60_000
const MAX_OUTPUT_CHARS = 64 * 1024
/** The vendor CLI gives up by itself at the end of the lifetime: let it say so first. */
const LIFETIME_GRACE_MS = 15_000
const KILL_AFTER_MS = 5_000
const NETWORK_RETRY_MS = 5_000
/** The wait doubles after each failure in a row, up to this many times the first. */
const NETWORK_RETRY_MAX_FACTOR = 12
const RESTART_NOTICE =
  "The connection dropped, so the earlier code no longer works. A new code replaces it here as soon as the network is back."
const MAX_INPUT_CHARS = 4096

const FINAL: ReadonlySet<LoginOperationState> = new Set(["succeeded", "expired", "cancelled", "failed"])

interface Operation {
  view: LoginOperationView
  plan: HeadlessLoginPlan
  adapter: ReauthAdapter
  target: ReauthTarget
  before: ParentAccountInfo
  replace: boolean
  staged?: StagedLogin
  /** What was stored just before the code was handed over; set once it was. */
  beforeCode?: ParentAccountInfo
  /** Stopped after the code was handed over: the end depends on what got stored. */
  stopped?: { state: "expired" | "cancelled"; error?: LoginFailure }
  output: string
  child?: LoginChild
  timer?: NodeJS.Timeout
  /** When the operation gives up for good (its timer). */
  deadlineMs: number
  /** The location it holds in `running`. */
  key: string
  /** Pending restart of the program after a network failure. */
  retry?: NodeJS.Timeout
  /** Network failures in a row since a code was last obtained. */
  failures: number
}

/** Two operations on the same key would write the same stored login, however its directory is spelled. */
function locationKey(t: ReauthTarget): string {
  if (t.source !== "codex") return t.source
  return `codex\u0000${realPath(resolveCodexHome(codexHomeOf(t)))}`
}

/** `path` without symlinks, for a directory that may not exist yet. */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPath(parent), basename(path))
  }
}
const codexHomeOf = (t: ReauthTarget) => (t.profile ? t.profile.codexHome : t.codexHome)

/**
 * `name` as a profile id, else as a parent (source or alias).
 * `codexHome` logs in to a Codex home that has no profile yet.
 */
export async function resolveReauthTarget(
  name: string,
  opts: { codexHome?: string } = {},
): Promise<{ adapter: ReauthAdapter; target: ReauthTarget }> {
  const known = () => listReauthAdapters().map(a => a.source).join(", ")
  const profile = await getAuthProfile(name)
  const adapter = findReauthAdapter(profile ? profile.source : name)
  if (!adapter) {
    throw new LoginOperationError(
      "unknown_target",
      profile === undefined
        ? `no auth profile or parent named "${name}". Parents: ${known()}. Profiles: agentproto auth profile list.`
        : profile.source === undefined
          ? `profile "${profile.id}" holds a stored key, not a login: there is nothing to log in again. ` +
            `Replace the key (agentproto auth profile rm ${profile.id}, then create it again).`
          : `profile "${profile.id}" has source "${profile.source}", which has no re-login adapter. Known: ${known()}.`,
    )
  }
  if (opts.codexHome !== undefined && (profile || adapter.source !== "codex")) {
    throw new LoginOperationError(
      "invalid_target",
      profile
        ? `profile "${profile.id}" already says where its login lives: do not pass a Codex home with it.`
        : `a Codex home only applies to the "codex" parent, not to "${adapter.source}".`,
    )
  }
  let codexHome: string | undefined
  try {
    if (opts.codexHome !== undefined) codexHome = resolveCodexHome(opts.codexHome)
    else if (profile?.codexHome !== undefined) resolveCodexHome(profile.codexHome)
  } catch (err) {
    throw new LoginOperationError("invalid_target", (err as Error).message)
  }
  return {
    adapter,
    target: {
      source: adapter.source,
      ...(profile ? { profile } : {}),
      ...(codexHome !== undefined ? { codexHome } : {}),
    },
  }
}

export class LoginOperations {
  private readonly operations = new Map<string, Operation>()
  /** Location key → operation id, held until its process is really gone. */
  private readonly running = new Map<string, string>()
  private readonly finishedListeners = new Set<(login: LoginOperationView) => void>()
  private readonly now: () => number
  private readonly spawn: (plan: HeadlessLoginPlan) => LoginChild
  private readonly retryDelayMs: number

  constructor(deps: LoginOperationsDeps = {}) {
    this.retryDelayMs = deps.retryDelayMs ?? NETWORK_RETRY_MS
    this.now = deps.now ?? Date.now
    this.spawn = deps.spawn ?? spawnLogin
  }

  /**
   * Start a login. Anything already stored at that place, readable or not, is
   * replaced only with `replace: true`.
   */
  async start(
    name: string,
    opts: { codexHome?: string; replace?: boolean } = {},
  ): Promise<LoginOperationView> {
    const { adapter, target } = await resolveReauthTarget(name, opts)
    if (!adapter.headless) {
      throw new LoginOperationError(
        "headless_unsupported",
        `${adapter.displayName} can only be logged in from a terminal: agentproto auth reauth ${name}`,
      )
    }
    const key = locationKey(target)
    const busy = this.running.get(key)
    if (busy !== undefined) {
      throw new LoginOperationError("login_in_progress", `a ${adapter.displayName} login is already in progress there`, busy)
    }
    if (this.running.size >= MAX_ACTIVE) {
      throw new LoginOperationError("too_many_logins", `${MAX_ACTIVE} logins are already in progress: finish or cancel one first`)
    }
    const id = `login_${randomUUID()}`
    // Reserved before the first await, so two starts cannot both pass.
    this.running.set(key, id)
    let op: Operation
    let plan: HeadlessLoginPlan
    let staged: StagedLogin | undefined
    try {
      const before = await adapter.inspect(target)
      if ((before.loggedIn || before.occupied) && opts.replace !== true) {
        throw new LoginOperationError(
          "login_exists",
          before.loggedIn
            ? `a ${adapter.displayName} login is already stored there. Ask for it to be replaced to log in again.`
            : `${adapter.displayName} may already have an access stored there that is not a readable login` +
              `${before.note ? ` (${before.note})` : ""}. Ask for it to be replaced to log in anyway.`,
        )
      }
      plan = adapter.headless(target, before)
      if (plan.ensureDir !== undefined) await mkdir(plan.ensureDir, { recursive: true, mode: 0o700 })
      staged = await plan.stage?.()
      if (staged) plan = { ...plan, env: { ...plan.env, ...staged.env } }
      const at = new Date(this.now()).toISOString()
      op = {
        view: {
          id,
          source: adapter.source,
          displayName: adapter.displayName,
          ...(target.profile ? { profile: target.profile.id } : {}),
          ...(codexHomeOf(target) !== undefined ? { codexHome: codexHomeOf(target)! } : {}),
          state: "starting",
          startedAt: at,
          updatedAt: at,
        },
        plan,
        adapter,
        target,
        before,
        replace: opts.replace === true,
        ...(staged ? { staged } : {}),
        output: "",
        deadlineMs: this.now() + plan.lifetimeMs + LIFETIME_GRACE_MS,
        key,
        failures: 0,
      }
      op.child = this.spawn(plan)
    } catch (err) {
      await staged?.discard().catch(() => {})
      this.running.delete(key)
      throw err
    }
    this.prune()
    this.operations.set(id, op)
    this.armDeadline(op)
    this.attach(op, plan)
    return this.viewOf(op)
  }

  /** (Re)starts the timer that ends the operation at its deadline. */
  private armDeadline(op: Operation): void {
    if (op.timer) clearTimeout(op.timer)
    op.timer = setTimeout(() => {
      this.stop(op, "expired", { code: "expired", message: "The login was not completed in time. Start again." })
    }, Math.max(0, op.deadlineMs - this.now()))
    op.timer.unref()
  }

  private attach(op: Operation, plan: HeadlessLoginPlan): void {
    const child = op.child!
    child.onOutput(text => this.onOutput(op, plan, text))
    child.onEnd(end => {
      void this.onEnd(op, plan, end).then(
        retrying => (retrying ? undefined : this.release(op)),
        () => this.release(op),
      )
    })
  }

  /** Its place is free once the result is checked and what was made aside is gone. */
  private async release(op: Operation): Promise<void> {
    await Promise.resolve(op.staged?.discard()).catch(() => {})
    this.running.delete(op.key)
  }

  /**
   * The network dropped under a code that is still waiting (a machine that was
   * paused, a link that blipped): start the program again, for a fresh code,
   * until the operation's own time is up. Never once the code was handed over.
   */
  private retryAfterNetworkFailure(op: Operation, plan: HeadlessLoginPlan, error: LoginFailure): boolean {
    if (error.code !== "network" || op.beforeCode || op.stopped) return false
    // Waits longer after each failure in a row: a provider is not asked for a code every few seconds.
    const delay = Math.min(this.retryDelayMs * 2 ** op.failures, this.retryDelayMs * NETWORK_RETRY_MAX_FACTOR)
    if (this.now() + delay >= op.deadlineMs) return false
    op.failures++
    const { prompt: _prompt, expiresAt: _expiresAt, ...rest } = op.view
    op.view = rest
    op.output = ""
    this.update(op, { state: "starting", notice: RESTART_NOTICE })
    // `onEnd` stopped the timer of the program that ended; the operation's own time keeps running.
    this.armDeadline(op)
    op.retry = setTimeout(() => {
      if (FINAL.has(op.view.state) || op.stopped) return
      try {
        op.child = this.spawn(plan)
      } catch {
        // `op.retry` is still set: `finish` frees the location and the staged login.
        this.finish(op, "failed", { error })
        return
      }
      op.retry = undefined
      this.attach(op, plan)
    }, delay)
    op.retry.unref()
    return true
  }

  /** Called with each login that is over, whatever its outcome. Returns the way to stop. */
  onFinished(listener: (login: LoginOperationView) => void): () => void {
    this.finishedListeners.add(listener)
    return () => void this.finishedListeners.delete(listener)
  }

  get(id: string): LoginOperationView {
    return this.viewOf(this.find(id))
  }

  /** Newest first. */
  list(): LoginOperationView[] {
    this.prune()
    return [...this.operations.values()].map(op => this.viewOf(op)).reverse()
  }

  /**
   * Hand the vendor CLI the code the provider's page gave. What is stored is
   * looked at once more first: the program replaces it without asking.
   */
  async submit(id: string, pasted: string): Promise<LoginOperationView> {
    const op = this.find(id)
    if (op.view.state !== "waiting" || !op.plan.readInput || !op.child?.write) {
      throw new LoginOperationError("input_not_expected", `this login is not waiting for a code (it is ${op.view.state})`)
    }
    const line = pasted.length > MAX_INPUT_CHARS ? undefined : op.plan.readInput(pasted.trim())
    // One line, whatever the adapter let through.
    if (line === undefined || !/^[\x20-\x7e]+$/.test(line)) {
      throw new LoginOperationError("invalid_input", "this is not the code the page gives: copy it again, whole. The login is still waiting.")
    }
    const { prompt: _answered, expiresAt: _expiresAt, ...rest } = op.view
    op.view = rest
    // Before the await: a code is taken once.
    this.update(op, { state: "confirming" })
    const stored = await op.adapter.inspect(op.target).catch((): ParentAccountInfo => ({ loggedIn: false, occupied: true }))
    // Cancelled, expired or ended meanwhile.
    if (op.view.state !== "confirming" || !op.child?.write) return this.viewOf(op)
    if ((stored.loggedIn || stored.occupied) && !op.replace) {
      this.finish(op, "failed", {
        error: {
          code: "login_exists",
          message:
            `${op.view.displayName} may have got another access while this login was waiting. ` +
            "The code was not used and nothing was replaced. Start again and ask for it to be replaced to log in anyway.",
        },
      })
      return this.viewOf(op)
    }
    op.beforeCode = stored
    op.child.write(line)
    return this.viewOf(op)
  }

  /**
   * Stop waiting. No effect once the stored login is being verified, or at the end.
   * Once the code was handed over, the state only changes when the program is
   * gone: it may have stored the login just before.
   */
  cancel(id: string): LoginOperationView {
    const op = this.find(id)
    if (["starting", "waiting", "confirming"].includes(op.view.state)) this.stop(op, "cancelled")
    return this.viewOf(op)
  }

  private stop(op: Operation, state: "expired" | "cancelled", error?: LoginFailure): void {
    if (op.stopped) return
    if (!op.beforeCode) {
      this.finish(op, state, error ? { error } : {})
      return
    }
    op.stopped = { state, ...(error ? { error } : {}) }
    if (op.timer) clearTimeout(op.timer)
    this.terminate(op)
  }

  private terminate(op: Operation): void {
    const child = op.child
    if (!child) return
    child.kill("SIGTERM")
    setTimeout(() => {
      if (op.child) child.kill("SIGKILL")
    }, KILL_AFTER_MS).unref()
  }

  private find(id: string): Operation {
    const op = this.operations.get(id)
    if (!op) throw new LoginOperationError("not_found", `no login operation "${id}" (they are forgotten when the daemon restarts)`)
    return op
  }

  private viewOf(op: Operation): LoginOperationView {
    return structuredClone(op.view)
  }

  private update(op: Operation, patch: Partial<LoginOperationView>): void {
    op.view = { ...op.view, ...patch, updatedAt: new Date(this.now()).toISOString() }
  }

  private onOutput(op: Operation, plan: HeadlessLoginPlan, text: string): void {
    if (FINAL.has(op.view.state)) return
    op.output = (op.output + text).slice(-MAX_OUTPUT_CHARS)
    if (op.view.state !== "starting") return
    const prompt = plan.readPrompt(stripVTControlCharacters(op.output))
    if (prompt) {
      op.failures = 0
      this.update(op, { state: "waiting", prompt, expiresAt: new Date(Math.min(this.now() + plan.lifetimeMs, op.deadlineMs)).toISOString() })
    }
  }

  private async onEnd(
    op: Operation,
    plan: HeadlessLoginPlan,
    end: { exitCode: number | null } | { error: NodeJS.ErrnoException },
  ): Promise<boolean> {
    // A stopped launcher may leave a child that ignored the first signal.
    if (FINAL.has(op.view.state) || op.stopped) op.child?.kill("SIGKILL")
    delete op.child
    // The time limit is for the person; checking the stored login is not under it.
    if (op.timer) clearTimeout(op.timer)
    if (FINAL.has(op.view.state)) return false
    if (op.stopped) {
      await this.endStopped(op, op.stopped)
      return false
    }
    if ("error" in end) {
      this.finish(op, "failed", {
        error:
          end.error.code === "ENOENT"
            ? { code: "program_missing", message: `\`${plan.command}\` is not installed on this machine, or not on the PATH of this process.` }
            : { code: "login_failed", message: `\`${plan.command}\` could not be started (${end.error.code ?? "unknown error"}).` },
      })
      return false
    }
    if (end.exitCode !== 0) {
      const error = plan.readFailure?.(stripVTControlCharacters(op.output)) ?? {
        code: "login_failed" as const,
        message:
          `\`${plan.description}\` stopped (exit code ${end.exitCode ?? "none"}) for a reason agentproto does not recognise. ` +
          "Run it in a terminal on this machine to read its message.",
      }
      if (this.retryAfterNetworkFailure(op, plan, error)) return true
      this.finish(op, error.code === "expired" ? "expired" : "failed", { error })
      return false
    }
    await this.check(op)
    return false
  }

  /** Stopped with the code already handed over: say what is stored, not what was asked. */
  private async endStopped(op: Operation, stopped: NonNullable<Operation["stopped"]>): Promise<void> {
    const after = await op.adapter.inspect(op.target).catch(() => undefined)
    if (after?.loggedIn && after.fingerprint !== op.beforeCode?.fingerprint) {
      await this.check(op, [`the login had already been stored when it ${stopped.state === "expired" ? "ran out of time" : "was cancelled"}`])
      return
    }
    this.finish(op, stopped.state, stopped.error ? { error: stopped.error } : {})
  }

  /** The program is done: check what is stored, and put it in place when it was made aside. */
  private async check(op: Operation, remarks: string[] = []): Promise<void> {
    const { prompt: _done, expiresAt: _expiresAt, ...rest } = op.view
    op.view = rest
    op.output = ""
    this.update(op, { state: "verifying" })
    try {
      const verification = await op.adapter.verify(op.staged?.target ?? op.target, op.before)
      const notes: string[] = []
      if (op.staged && verification.status !== "failed") {
        try {
          notes.push(...(await op.staged.install({ replace: op.replace })))
        } catch (err) {
          verification.status = "failed"
          verification.problems.push(err instanceof LoginOperationError ? err.message : "the new login could not be put in place")
        }
      }
      const restored = await op.adapter.restore?.({
        target: op.target,
        before: op.before,
        ...(verification.parent ? { after: verification.parent } : {}),
      })
      if (verification.status === "failed") {
        const kept = op.staged ? ". The new login was discarded, what was stored before is unchanged." : ""
        this.finish(op, "failed", { error: { code: "verification_failed", message: verification.problems.join("; ") + kept } })
        return
      }
      const after = verification.parent
      this.finish(op, "succeeded", {
        result: {
          account: {
            ...(after?.id !== undefined ? { id: after.id } : {}),
            ...(after?.label !== undefined ? { label: after.label } : {}),
          },
          loginExpiresAt: after?.expiresAtMs !== undefined ? new Date(after.expiresAtMs).toISOString() : null,
          checked: verification.checked,
          notChecked: verification.notChecked,
          sideEffects: [...remarks, ...verification.sideEffects, ...notes, ...(restored === undefined ? [] : [restored].flat())],
        },
      })
    } catch {
      this.finish(op, "failed", {
        error: { code: "verification_failed", message: "the login finished but the stored login could not be checked" },
      })
    }
  }

  /** Final step: drops the prompt and the output, and stops the process if it still runs. */
  private finish(
    op: Operation,
    state: "succeeded" | "expired" | "cancelled" | "failed",
    patch: Pick<LoginOperationView, "error" | "result"> = {},
  ): void {
    if (op.timer) clearTimeout(op.timer)
    if (op.retry) {
      // No program is running to release this place when it ends.
      clearTimeout(op.retry)
      op.retry = undefined
      void this.release(op)
    }
    const { prompt: _prompt, expiresAt: _expiresAt, notice: _notice, ...rest } = op.view
    op.view = rest
    op.output = ""
    this.update(op, { state, ...patch })
    for (const listener of this.finishedListeners) {
      try {
        listener(this.viewOf(op))
      } catch {
        // a listener never changes the outcome
      }
    }
    this.terminate(op)
  }

  private prune(): void {
    const limit = this.now() - KEEP_FINISHED_MS
    const finished = [...this.operations.values()].filter(op => FINAL.has(op.view.state))
    const excess = this.operations.size - MAX_KEPT
    finished.forEach((op, i) => {
      if (i < excess || Date.parse(op.view.updatedAt) < limit) this.operations.delete(op.view.id)
    })
  }
}

/**
 * What the vendor CLI gets of this process's environment. An allowlist: the
 * daemon's own holds provider keys, and one of them (`OPENAI_API_KEY`, …) could
 * also change what the login does.
 */
const ENV_ALLOWED = new Set(
  (
    "PATH HOME USER LOGNAME SHELL LANG LANGUAGE TZ TERM TMPDIR TMP TEMP " +
    "XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS " +
    "HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS CODEX_CA_CERTIFICATE " +
    "CODEX_HOME SYSTEMROOT WINDIR COMSPEC PATHEXT USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA"
  ).split(" "),
)

export function loginEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (e): e is [string, string] => e[1] !== undefined && (ENV_ALLOWED.has(e[0].toUpperCase()) || e[0].startsWith("LC_")),
    ),
  )
}

const liveGroups = new Set<() => void>()
let exitHook = false

function spawnLogin(plan: HeadlessLoginPlan): LoginChild {
  const posix = process.platform !== "win32"
  // Its own process group: vendor CLIs are often a launcher around the real program, and both must stop together.
  const child = spawn(plan.command, plan.args, {
    stdio: [plan.readInput ? "pipe" : "ignore", "pipe", "pipe"],
    env: { ...loginEnv(process.env), ...plan.env },
    detached: posix,
    windowsHide: true,
  })
  const kill = (signal: "SIGTERM" | "SIGKILL") => {
    if (child.pid === undefined) return
    try {
      if (posix) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      // already gone
    }
  }
  const stop = () => kill("SIGKILL")
  liveGroups.add(stop)
  if (!exitHook) {
    exitHook = true
    process.once("exit", () => liveGroups.forEach(s => s()))
  }
  let failed: NodeJS.ErrnoException | undefined
  // A program that stopped before reading its code: `onEnd` says so.
  child.stdin?.on("error", () => {})
  return {
    write: line => void child.stdin?.write(`${line}\n`),
    onOutput(listener) {
      for (const stream of [child.stdout, child.stderr]) stream?.setEncoding("utf8").on("data", listener)
    },
    onEnd(listener) {
      let ended = false
      const end = (e: Parameters<typeof listener>[0]) => {
        if (ended) return
        ended = true
        liveGroups.delete(stop)
        listener(e)
      }
      child.on("error", err => {
        failed = err
        if (child.pid === undefined) end({ error: err })
      })
      child.on("close", code => end(failed ? { error: failed } : { exitCode: code }))
    },
    kill,
  }
}

/** The operations of this process (the daemon's, for its HTTP routes). */
export const loginOperations = new LoginOperations()
