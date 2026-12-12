/**
 * `local` driver: serves a model from an engine already installed on this
 * machine (llama-server for gguf, an MLX server for mlx). The process is started
 * through an injectable Launcher, so the driver itself never spawns anything and
 * tests run with a fake. A local target costs nothing and stops when idle.
 */
import type { ArtifactFormat } from "./core"
import { ModelHostError } from "./errors"
import type { CallRequest, CallResponse, DeploymentState, ServeDriver } from "./service"
import type { Target } from "./target"

export type LocalEngine = "llama-server" | "mlx"

/** What the lane serves: which engine, which weights, on which port. */
export interface LocalServeSpec {
  engine: LocalEngine
  /** Path of the weights on disk (a gguf file, or an mlx model directory). */
  modelPath: string
  port: number
  /** Extra engine arguments, passed through verbatim. */
  args?: readonly string[]
}

export interface LaunchedServer {
  readonly baseUrl: string
  /** True once the engine answers requests. */
  isReady(): Promise<boolean>
  /** True while the process is alive. */
  isAlive(): boolean
  stop(): Promise<void>
}

export interface Launcher {
  start(spec: LocalServeSpec): Promise<LaunchedServer>
}

export type LocalHttp = (baseUrl: string, req: CallRequest) => Promise<CallResponse>

export interface LocalDriverOptions {
  launcher: Launcher
  /** Serve spec per target id. */
  specs: Readonly<Record<string, LocalServeSpec>>
  /** Injected clock (ms); defaults to Date.now. */
  nowMs?: () => number
  /** Stop a server idle for this many seconds (see `sweepIdle`). Default 600. */
  idleSeconds?: number
  /** Forwards a call to the running server; defaults to a fetch of /v1/chat/completions. */
  http?: LocalHttp
}

interface Running {
  server: LaunchedServer
  lastActivityMs: number
}

const defaultHttp: LocalHttp = async (baseUrl, req) => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req.body),
  })
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => {
    headers[k] = v
  })
  return { status: res.status, headers, body: await res.json().catch(() => null) }
}

/** Format an engine loads. */
export function engineFormat(engine: LocalEngine): ArtifactFormat {
  return engine === "mlx" ? "mlx" : "gguf"
}

/** A local target: price 0, device jurisdiction, stops when idle. */
export function localTarget(opts: {
  id: string
  engine: LocalEngine
  quantizations?: Target["capabilities"]["quantizations"]
  idleSeconds?: number
  toolCalling?: boolean
}): Target {
  return {
    id: opts.id,
    provider: "local",
    reserve: "device",
    flavor: opts.engine,
    gpuMemoryGb: 0,
    jurisdiction: "device",
    euCompany: false,
    kind: "local",
    catalogEurPerHour: 0,
    creditEligible: false,
    acceptedFormats: [engineFormat(opts.engine)],
    autoStop: { kind: "scale_to_zero", seconds: opts.idleSeconds ?? 600 },
    capabilities: {
      hotLora: false,
      quantizations: opts.quantizations ?? ["gguf"],
      toolCalling: opts.toolCalling ?? false,
    },
    qualified: [],
  }
}

export class LocalDriver implements ServeDriver {
  readonly provider = "local"
  private readonly running = new Map<string, Running>()
  private readonly starting = new Map<string, Promise<void>>()
  private readonly now: () => number
  private readonly idleMs: number
  private readonly http: LocalHttp

  constructor(private readonly opts: LocalDriverOptions) {
    this.now = opts.nowMs ?? Date.now
    this.idleMs = (opts.idleSeconds ?? 600) * 1000
    this.http = opts.http ?? defaultHttp
  }

  private spec(t: Target): LocalServeSpec {
    const s = this.opts.specs[t.id]
    if (!s) throw new ModelHostError("provider_unavailable", { targetId: t.id, detail: "no local serve spec for this target" })
    return s
  }

  /** Starts the engine if needed. Idempotent: concurrent calls share one launch. */
  private ensureStarted(t: Target): Promise<void> {
    const cur = this.running.get(t.id)
    if (cur?.server.isAlive()) return Promise.resolve()
    const pending = this.starting.get(t.id)
    if (pending) return pending
    const spec = this.spec(t)
    const p = this.opts.launcher
      .start(spec)
      .then((server) => {
        this.running.set(t.id, { server, lastActivityMs: this.now() })
      })
      .finally(() => {
        this.starting.delete(t.id)
      })
    this.starting.set(t.id, p)
    return p
  }

  async state(t: Target): Promise<DeploymentState> {
    if (this.starting.has(t.id)) return { phase: "starting", minReplicas: 0 }
    const r = this.running.get(t.id)
    if (!r) return { phase: "standby", minReplicas: 0 }
    if (!r.server.isAlive()) {
      this.running.delete(t.id)
      return { phase: "failed", minReplicas: 0, detail: "local server exited" }
    }
    return { phase: (await r.server.isReady()) ? "ready" : "starting", minReplicas: 0 }
  }

  async wakePing(t: Target): Promise<void> {
    await this.ensureStarted(t)
  }

  async setMinReplicas(t: Target, n: number): Promise<void> {
    return this.scale(t, n)
  }

  async scale(t: Target, n: number): Promise<void> {
    if (n >= 1) await this.ensureStarted(t)
    else await this.stop(t)
  }

  async stop(t: Target): Promise<void> {
    const r = this.running.get(t.id)
    this.running.delete(t.id)
    await r?.server.stop()
  }

  async cancelPending(t: Target): Promise<void> {
    const pending = this.starting.get(t.id)
    if (!pending) return
    await pending.catch(() => undefined)
    await this.stop(t)
  }

  async invoke(t: Target, req: CallRequest): Promise<CallResponse> {
    const r = this.running.get(t.id)
    if (!r || !r.server.isAlive() || !(await r.server.isReady())) {
      void this.ensureStarted(t).catch(() => undefined)
      throw new ModelHostError("wake_in_progress", { targetId: t.id, retryAfterSeconds: 5 })
    }
    r.lastActivityMs = this.now()
    return this.http(r.server.baseUrl, req)
  }

  /**
   * Stops every server idle longer than `idleSeconds`. The driver holds no
   * timer: the caller (daemon tick) invokes this. Returns the stopped target ids.
   */
  async sweepIdle(): Promise<string[]> {
    const stopped: string[] = []
    const now = this.now()
    for (const [id, r] of [...this.running]) {
      if (now - r.lastActivityMs >= this.idleMs) {
        this.running.delete(id)
        await r.server.stop()
        stopped.push(id)
      }
    }
    return stopped
  }
}
