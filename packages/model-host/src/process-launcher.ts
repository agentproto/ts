/**
 * Concrete Launcher for the `local` driver (Node only; import from
 * "@agentproto/model-host/launcher"). Starts llama-server (gguf) or an MLX
 * server (mlx) as a supervised child process: bounded restart with exponential
 * backoff, a journal file, group-wide stop. It spawns an engine that is already
 * installed; it never downloads anything.
 *
 * The daemon does not call it yet: it is the process seam a daemon hook plugs
 * into (see LocalDriver).
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import { appendFileSync, createWriteStream, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { LaunchedServer, Launcher, LocalEngine, LocalServeSpec } from "./local-driver"

export interface EngineCommand {
  command: string
  args: readonly string[]
}

export type CommandBuilder = (spec: LocalServeSpec) => EngineCommand

/** Default command lines. Binds to loopback only. */
export const DEFAULT_COMMANDS: Record<LocalEngine, CommandBuilder> = {
  "llama-server": (s) => ({
    command: "llama-server",
    args: ["-m", s.modelPath, "--host", "127.0.0.1", "--port", String(s.port), ...(s.args ?? [])],
  }),
  mlx: (s) => ({
    command: "mlx_lm.server",
    args: ["--model", s.modelPath, "--host", "127.0.0.1", "--port", String(s.port), ...(s.args ?? [])],
  }),
}

export interface RestartPolicy {
  /** Failures allowed inside `windowMs` before giving up. */
  maxRestarts: number
  windowMs: number
  baseDelayMs: number
  factor: number
  maxDelayMs: number
}

export const DEFAULT_RESTART_POLICY: RestartPolicy = {
  maxRestarts: 3,
  windowMs: 60_000,
  baseDelayMs: 500,
  factor: 2,
  maxDelayMs: 10_000,
}

export interface ProcessLauncherOptions {
  /** Directory of the journal files (`<engine>-<port>.log`). */
  logDir: string
  commands?: Partial<Record<LocalEngine, CommandBuilder>>
  restart?: Partial<RestartPolicy>
  /** Readiness probe; default GETs `<baseUrl>/v1/models`. */
  probe?: (baseUrl: string) => Promise<boolean>
  env?: NodeJS.ProcessEnv
  /** Grace before SIGKILL on stop, ms. Default 3000. */
  killGraceMs?: number
}

const defaultProbe = async (baseUrl: string): Promise<boolean> => {
  try {
    return (await fetch(`${baseUrl}/v1/models`)).ok
  } catch {
    return false
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export class ProcessLauncher implements Launcher {
  private readonly policy: RestartPolicy
  constructor(private readonly opts: ProcessLauncherOptions) {
    this.policy = { ...DEFAULT_RESTART_POLICY, ...opts.restart }
  }

  async start(spec: LocalServeSpec): Promise<LaunchedServer> {
    mkdirSync(this.opts.logDir, { recursive: true })
    const build = this.opts.commands?.[spec.engine] ?? DEFAULT_COMMANDS[spec.engine]
    const server = new SupervisedServer(spec, build(spec), join(this.opts.logDir, `${spec.engine}-${spec.port}.log`), {
      policy: this.policy,
      probe: this.opts.probe ?? defaultProbe,
      env: this.opts.env ?? process.env,
      killGraceMs: this.opts.killGraceMs ?? 3000,
    })
    server.spawnChild()
    return server
  }
}

class SupervisedServer implements LaunchedServer {
  readonly baseUrl: string
  private child?: ChildProcess
  private stopped = false
  private gaveUp = false
  private failures: number[] = []
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    spec: LocalServeSpec,
    private readonly cmd: EngineCommand,
    private readonly logPath: string,
    private readonly o: { policy: RestartPolicy; probe: (u: string) => Promise<boolean>; env: NodeJS.ProcessEnv; killGraceMs: number },
  ) {
    this.baseUrl = `http://127.0.0.1:${spec.port}`
  }

  private journal(line: string): void {
    appendFileSync(this.logPath, `${new Date().toISOString()} [launcher] ${line}\n`)
  }

  spawnChild(): void {
    this.journal(`start ${this.cmd.command} ${this.cmd.args.join(" ")}`)
    const log = createWriteStream(this.logPath, { flags: "a" })
    const child = nodeSpawn(this.cmd.command, [...this.cmd.args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: this.o.env,
    })
    this.child = child
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    const onEnd = (why: string) => {
      if (this.child !== child) return
      this.child = undefined
      log.end()
      if (this.stopped) return
      this.journal(`exited (${why})`)
      this.scheduleRestart()
    }
    child.once("error", (e) => onEnd(`spawn error: ${e.message}`))
    child.once("exit", (code, sig) => onEnd(`code=${code} signal=${sig}`))
  }

  private scheduleRestart(): void {
    const { policy } = this.o
    const now = Date.now()
    this.failures = [...this.failures.filter((t) => now - t < policy.windowMs), now]
    if (this.failures.length > policy.maxRestarts) {
      this.gaveUp = true
      this.journal(`giving up after ${this.failures.length} failures in ${policy.windowMs}ms`)
      return
    }
    const delay = Math.min(policy.baseDelayMs * policy.factor ** (this.failures.length - 1), policy.maxDelayMs)
    this.journal(`restart ${this.failures.length}/${policy.maxRestarts} in ${delay}ms`)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.stopped) this.spawnChild()
    }, delay)
  }

  /** Alive while running or waiting for a bounded restart; false once stopped or given up. */
  isAlive(): boolean {
    return !this.stopped && !this.gaveUp
  }

  async isReady(): Promise<boolean> {
    return this.child !== undefined && this.isAlive() && this.o.probe(this.baseUrl)
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    const child = this.child
    this.child = undefined
    this.journal("stop requested")
    const pid = child?.pid
    if (pid === undefined) return
    const signal = (s: NodeJS.Signals) => {
      try {
        process.kill(-pid, s) // the child is a process-group leader
      } catch {
        /* already gone */
      }
    }
    signal("SIGTERM")
    const deadline = Date.now() + this.o.killGraceMs
    while (alive(pid) && Date.now() < deadline) await sleep(25)
    if (alive(pid)) signal("SIGKILL")
  }
}
