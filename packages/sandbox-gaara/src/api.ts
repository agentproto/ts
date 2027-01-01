/**
 * Tiny typed Gaara API client (https://docs.gaara.sh/api) over injectable
 * `fetch`. No SDK: the API is plain JSON over HTTPS.
 *
 * - auth: `Authorization: Bearer <key>` (never logged, never part of an error).
 * - errors: `{"code","error","retry_after"}`; branch on `code`, not the text.
 * - short `exec` is capped at 30s; longer work goes through `/commands`.
 * - every call that is safe to repeat carries its own idempotency handle
 *   (`Idempotency-Key` for create, `command_id` for commands), so a lost reply
 *   never starts a second box or runs a command twice.
 */

import { randomUUID } from "node:crypto"

export const DEFAULT_API_URL = "https://app.gaara.sh"

const REQUEST_TIMEOUT_MS = 60_000
const MAX_ATTEMPTS = 4
const MAX_RETRY_AFTER_SECONDS = 30
/** Error codes that mean "nothing happened, ask again". */
const RETRYABLE_CODES = new Set(["sandbox_busy", "too_many_requests", "rate_limited", "state_change_limit"])
/** Error codes that mean the account or the fleet has no room for another box. */
const CAPACITY_CODES = new Set([
  "running_limit",
  "stored_limit",
  "account_storage_full",
  "no_credit",
  "plan_required",
  "free_hours_used",
  "too_many_requests",
  "server_busy",
])

export type GaaraSize = "small" | "default" | "large"
export type GaaraAtStop = "keep" | "delete"

export interface GaaraSandbox {
  id: string
  name?: string
  /** `starting`, `running`, `paused`, `stopping`, `stopped`, `failed`, `deleted`. */
  state: string
  mode?: string
  labels?: Record<string, string>
  at_stop?: GaaraAtStop
  can_restart?: boolean
  memory_mb?: number
  created_at?: number
}

export interface GaaraCreateInput {
  name?: string
  size?: GaaraSize
  mode?: "standby" | "always-on"
  at_stop?: GaaraAtStop
  auto_stop?: number | null
  labels?: Record<string, string>
  from_snapshot?: string
  internet?: boolean
  network?: { domains?: string[]; cidrs?: string[] }
  secrets?: string[]
  gaara_sign_in?: boolean
}

export interface GaaraExecResult {
  stdout: string
  stderr: string
  exit_code: number
  timed_out?: boolean
  truncated?: boolean
}

export interface GaaraCommandRead {
  state: "running" | "finished" | string
  /** base64 */
  stdout: string
  /** base64 */
  stderr: string
  next_stdout: number
  next_stderr: number
  skipped?: number
  exit_code?: number
  timed_out?: boolean
  end_reason?: string
}

export interface GaaraPort {
  port: number
  access: "public" | "link" | string
  url: string
}

export class GaaraApiError extends Error {
  readonly status: number | null
  readonly code: string

  constructor(message: string, opts: { status: number | null; code: string }) {
    super(message)
    this.name = "GaaraApiError"
    this.status = opts.status
    this.code = opts.code
  }
}

/** True when the failure means "no room for another box on this account". */
export function isGaaraCapacityError(err: unknown): boolean {
  return err instanceof GaaraApiError && CAPACITY_CODES.has(err.code)
}

export function isGaaraNotFound(err: unknown): boolean {
  return err instanceof GaaraApiError && err.status === 404 && err.code === "not_found"
}

export interface GaaraClientOpts {
  apiKey: string
  apiUrl?: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

interface RequestOpts {
  body?: unknown
  idempotencyKey?: string
  /** False for calls whose repetition would not be harmless. Default true. */
  repeatable?: boolean
  timeoutMs?: number
}

export class GaaraClient {
  private readonly apiKey: string
  private readonly apiUrl: string
  private readonly fetchImpl: typeof fetch
  readonly sleep: (ms: number) => Promise<void>

  constructor(opts: GaaraClientOpts) {
    this.apiKey = opts.apiKey
    this.apiUrl = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "")
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.sleep = opts.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  private async request<T>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const repeatable = opts.repeatable ?? true
    // Route only: query strings can carry box paths.
    const route = `${method} ${path.split("?")[0]}`
    for (let attempt = 1; ; attempt++) {
      let res: Response
      try {
        res = await this.fetchImpl(`${this.apiUrl}/v1${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
        })
      } catch {
        if (repeatable && attempt < MAX_ATTEMPTS) {
          await this.sleep(500 * attempt)
          continue
        }
        throw new GaaraApiError(`gaara: transport failure calling ${route}`, {
          status: null,
          code: "transport_error",
        })
      }
      if (res.ok) return (await res.json()) as T

      const body = (await res.json().catch(() => ({}))) as {
        code?: unknown
        error?: unknown
        retry_after?: unknown
      }
      const code = typeof body.code === "string" ? body.code : "http_error"
      const retryAfter = Number(body.retry_after ?? res.headers?.get("retry-after") ?? attempt)
      const retryable = RETRYABLE_CODES.has(code) || (repeatable && res.status >= 500)
      // A long Retry-After (hourly or daily start limit) is a capacity answer.
      if (retryable && attempt < MAX_ATTEMPTS && !(retryAfter > MAX_RETRY_AFTER_SECONDS)) {
        await this.sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : attempt) * 1000)
        continue
      }
      const message = typeof body.error === "string" ? body.error : `${route} failed with HTTP ${res.status}`
      throw new GaaraApiError(`gaara: ${message} (HTTP ${res.status}, code "${code}")`, {
        status: res.status,
        code,
      })
    }
  }

  private box(id: string): string {
    return `/sandboxes/${encodeURIComponent(id)}`
  }

  createSandbox(input: GaaraCreateInput, idempotencyKey: string = randomUUID()): Promise<GaaraSandbox> {
    return this.request("POST", "/sandboxes", { body: input, idempotencyKey })
  }

  getSandbox(id: string): Promise<GaaraSandbox> {
    return this.request("GET", this.box(id))
  }

  /** `label` is `key` or `key:value`; several are ANDed. */
  async listSandboxes(labels: string[] = []): Promise<GaaraSandbox[]> {
    const qs = new URLSearchParams(labels.map(label => ["label", label]))
    const suffix = labels.length > 0 ? `?${qs.toString()}` : ""
    const reply = await this.request<{ sandboxes?: GaaraSandbox[] }>("GET", `/sandboxes${suffix}`)
    return reply.sandboxes ?? []
  }

  /** The service answers ok for an already deleted box; an id it does not know
   *  is a 404 `not_found`, which callers handle. */
  async deleteSandbox(id: string): Promise<void> {
    await this.request("DELETE", this.box(id))
  }

  /** Pause: memory, files and programs are kept. */
  async freeze(id: string): Promise<void> {
    await this.request("POST", `${this.box(id)}/freeze`, { body: {} })
  }

  async wake(id: string): Promise<void> {
    await this.request("POST", `${this.box(id)}/wake`, { body: {} })
  }

  /** Start a STOPPED box (auto-stop); `wake` does not. */
  async start(id: string): Promise<void> {
    await this.request("POST", `${this.box(id)}/start`, { body: {} })
  }

  /** Start a FAILED box again (running programs are lost). */
  async restart(id: string): Promise<void> {
    await this.request("POST", `${this.box(id)}/restart`, { body: {} })
  }

  /** Re-arm auto-stop: `seconds` counts from now. */
  async setAutoStop(id: string, seconds: number, atStop: GaaraAtStop): Promise<void> {
    await this.request("PUT", `${this.box(id)}/auto-stop`, {
      body: { auto_stop: seconds, ...(atStop === "delete" ? { at_stop: "delete" } : {}) },
    })
  }

  /** Short command, at most 30 seconds. */
  exec(
    id: string,
    input: { command: string[]; timeout: number; env?: Record<string, string> },
  ): Promise<GaaraExecResult> {
    return this.request("POST", `${this.box(id)}/exec`, {
      body: { ...input, command_id: randomUUID() },
    })
  }

  async startCommand(
    id: string,
    input: { command_id: string; command: string[]; timeout: number; env?: Record<string, string> },
  ): Promise<void> {
    await this.request("POST", `${this.box(id)}/commands`, { body: input, timeoutMs: 120_000 })
  }

  readCommand(
    id: string,
    commandId: string,
    positions: { stdout: number; stderr: number },
    waitSeconds = 20,
  ): Promise<GaaraCommandRead> {
    const qs = new URLSearchParams({
      stdout: String(positions.stdout),
      stderr: String(positions.stderr),
      wait: String(waitSeconds),
    })
    return this.request("GET", `${this.box(id)}/commands/${encodeURIComponent(commandId)}?${qs}`)
  }

  async stopCommand(id: string, commandId: string): Promise<void> {
    await this.request("POST", `${this.box(id)}/commands/${encodeURIComponent(commandId)}/stop`, { body: {} })
  }

  /** UTF-8 text only, 8 MiB per file; replaces the file, creates parents. */
  async writeTextFile(id: string, path: string, content: string): Promise<void> {
    await this.request("PUT", `${this.box(id)}/files`, { body: { path, content }, timeoutMs: 120_000 })
  }

  async listPorts(id: string): Promise<GaaraPort[]> {
    const reply = await this.request<{ ports?: GaaraPort[] }>("GET", `${this.box(id)}/ports`)
    return reply.ports ?? []
  }

  openPort(id: string, port: number): Promise<GaaraPort> {
    return this.request("PUT", `${this.box(id)}/ports/${port}`, { body: { access: "public" } })
  }
}
