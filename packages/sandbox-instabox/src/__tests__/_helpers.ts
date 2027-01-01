import { vi } from "vitest"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import type { SandboxSpec, SandboxBootOpts, BootedSandbox } from "@agentproto/sandbox"
import {
  SandboxBoxGoneError,
  isSandboxBoxGoneError,
  isSandboxQuotaError,
} from "@agentproto/sandbox"
import {
  BACKGROUND_REDIRECT,
  AGENTPROTO_METADATA_KEY,
  AUTH_TOKEN_ENV_VAR,
  ENV_FILE_PATH,
  SYSTEMD_UNIT_PATH,
  createInstaboxSandboxProvider,
  instaboxSandboxProvider,
  normalizeQuotaError,
} from "../provider.js"
import { InstaboxApiError, isInstaboxQuotaFailure } from "../api.js"

/** Sentinel values proving keys/secrets never leak into errors or argv. */
export const SENTINEL_API_KEY = "ibk_sentinel_DO_NOT_ECHO"
export const SENTINEL_SECRET = "sk-openrouter-sentinel-secret-xyz"
export const CRED_ENV_KEY = "OPENROUTER_API_KEY"
export const HEALTH_EDGE_SUFFIX = ".instabox.tech"

export interface RecordedRequest {
  method: string
  url: URL
  apiKey: string
  idempotencyKey?: string
  body: string
}

interface RequestInitShape {
  method?: string
  body?: string
  headers?: Record<string, string>
}

export interface FakeExec {
  cmd: string
  stdin?: string
  envs?: Record<string, string>
  timeoutSeconds?: number
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  truncated: boolean
}

export interface FakeMachine {
  id: string
  name: string
  state: string
  runtime: { ready: boolean }
  metadata: Record<string, string>
  create: Record<string, unknown>
}

interface FakePort {
  id: string
  port: number
  url: string
  expiresAt: null
}

function fakeResponse(status: number, body: unknown): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(JSON.parse(text)),
  } as unknown as Response
}

function fakeErrorBody(status: number, code: string, message: string): Response {
  return fakeResponse(status, { error: { code, message, requestId: `req_${status}`, retryable: false } })
}

/** Scripted fake of the InstaBox surface the provider exercises, plus a tiny
 *  in-box bash emulation for the exact exec command shapes it builds. */
export class FakeApi {
  readonly requests: RecordedRequest[] = []
  readonly creates: Record<string, unknown>[] = []
  readonly execBodies: FakeExec[] = []
  readonly deleted: string[] = []
  readonly machineVerbs: string[] = []
  readonly ops: Map<string, Record<string, unknown>> = new Map()
  readonly ports: Map<string, FakePort> = new Map()
  readonly boxFiles: Map<string, Uint8Array> = new Map()
  readonly envFileWrites: string[] = []
  readonly unitFileWrites: string[] = []
  envFileChmod = false
  daemonInstalled = false
  nextMachineId = 0
  nextOpId = 0
  usage: { limits: { maxMachines: number } } = { limits: { maxMachines: 5 } }
  overrideResponse: ((req: RecordedRequest) => Response | null) | null = null
  overrideExec: ((exec: FakeExec) => FakeExec) | null = null

  constructor(readonly apiKey: string = SENTINEL_API_KEY) {}

  buildFetch(): (input: unknown, init?: RequestInitShape) => Response {
    const api = this
    return (input: unknown, init?: RequestInitShape) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      const body = typeof init?.body === "string" ? init.body : ""
      const apiKey = init?.headers?.["X-API-Key"] ?? ""
      const idempotencyKey = init?.headers?.["Idempotency-Key"]
      const request: RecordedRequest = {
        method,
        url,
        apiKey,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        body,
      }
      // Public edge: the /health probe answers 200 only once the daemon is up.
      if (url.host.endsWith(HEALTH_EDGE_SUFFIX)) {
        const healthy = api.daemonInstalled && url.pathname === "/health"
        if (process.env.DEBUG_INSTABOX) console.log("[fake-edge]", method, url.pathname, healthy)
        return healthy ? fakeResponse(200, "ok") : fakeResponse(502, "edge")
      }
      api.requests.push(request)
      const customAnswer = api.overrideResponse !== null ? api.overrideResponse(request) : null
      if (customAnswer !== null) return customAnswer
      const answer = api.route(method, url)
      if (process.env.DEBUG_INSTABOX) console.log("[fake]", method, url.pathname, "→", answer.status)
      return answer
    }
  }

  route(method: string, url: URL): Response {
    const mk = (status: number, body: unknown): Response => fakeResponse(status, body)
    const notFound = (): Response => fakeErrorBody(404, "not_found", "machine not found")
    const path = url.pathname

    // Measured live: every mutating call except exec (DELETE, PATCH, POST
    // create/ports/verbs) answers 400 without an Idempotency-Key header.
    if (
      method !== "GET" &&
      !path.endsWith("/exec") &&
      (this.requests.at(-1)?.idempotencyKey ?? "") === ""
    ) {
      return fakeErrorBody(400, "bad_request", "Idempotency-Key header is required (1-200 printable characters)")
    }

    if (method === "GET" && path === "/v1/usage") return mk(200, this.usage)
    if (method === "GET" && path === "/v1/machines") {
      return mk(200, { machines: [...this.machineStates.values()].map(machineJson) })
    }
    if (method === "POST" && path === "/v1/machines") {
      const body = JSON.parse(this.requests.at(-1)!.body) as Record<string, unknown>
      this.creates.push(body)
      this.nextMachineId++
      const id = `m_fake${this.nextMachineId}`
      this.machineStates.set(id, {
        id,
        name: String(body.name),
        state: "running",
        runtime: { ready: true },
        metadata: (body.metadata as Record<string, string>) ?? {},
        create: body,
      })
      const op = this.spawnOperation(id, "succeeded")
      this.machinesInstalledSoon.add(id)
      return op
    }

    const machineRoute = /^\/v1\/machines\/([^/]+)$/.exec(path)
    if (machineRoute) {
      const machine = this.find(decodeURIComponent(machineRoute[1]!))
      if (!machine) return notFound()
      if (method === "GET") return mk(200, machineJson(machine))
      if (method === "PATCH") {
        const patch = JSON.parse(this.requests.at(-1)!.body) as Record<string, unknown>
        machine.create.patchLog = [...((machine.create.patchLog as unknown[] | undefined) ?? []), patch]
        // Measured live: PATCH answers 200 with the MACHINE (operationId null),
        // not a 202 operation.
        return mk(200, { ...machineJson(machine), operationId: null })
      }
      if (method === "DELETE") {
        const snapshot = machineJson(machine)
        this.deleted.push(machine.id)
        this.machineStates.delete(machine.id)
        return this.spawnOperation(machine.id, "succeeded", snapshot)
      }
    }

    const machineSub = /^\/v1\/machines\/([^/]+)\/(.+)$/.exec(path)
    if (machineSub) {
      const key = decodeURIComponent(machineSub[1]!)
      const verb = machineSub[2]!
      const machine = this.find(key)
      if (verb === "exec" && method === "POST") {
        const body = JSON.parse(this.requests.at(-1)!.body) as FakeExec
        const answer = this.runExec(body)
        this.execBodies.push({
          ...body,
          stdout: answer.stdout,
          stderr: answer.stderr,
          exitCode: answer.exitCode,
          timedOut: answer.timedOut,
          truncated: answer.truncated,
        })
        return mk(200, {
          stdout: answer.stdout,
          stderr: answer.stderr,
          exitCode: answer.exitCode,
          timedOut: answer.timedOut,
          truncated: answer.truncated,
        })
      }
      if (!machine) return notFound()
      if (verb === "ports" && method === "POST") {
        const port = (JSON.parse(this.requests.at(-1)!.body) as { port: number }).port
        const key2 = `${machine.id}:${port}`
        let entry = this.ports.get(key2)
        if (!entry) {
          entry = {
            id: `p_${machine.id}_${port}`,
            port,
            url: `https://${port}-${machine.id.replace(/^m_/, "")}.instabox.tech`,
            expiresAt: null,
          }
          this.ports.set(key2, entry)
        }
        return mk(201, entry)
      }
      if ((verb === "suspend" || verb === "resume" || verb === "stop" || verb === "start") && method === "POST") {
        this.machineVerbs.push(verb)
        if (verb === "start" || verb === "resume") machine.state = "running"
        if (verb === "suspend") machine.state = "suspended"
        if (verb === "stop") machine.state = "stopped"
        return this.spawnOperation(machine.id, "succeeded")
      }
      if (verb === "wake" && method === "POST") {
        this.machineVerbs.push("wake")
        machine.state = "running"
        return mk(200, {})
      }
    }

    const opsRoute = /^\/v1\/operations\/([^?]+)/.exec(path)
    if (method === "GET" && opsRoute) {
      const op = this.ops.get(decodeURIComponent(opsRoute[1]!))
      if (!op) return fakeErrorBody(404, "not_found", "operation not found")
      return mk(200, op)
    }
    return mk(500, { error: { code: "internal", message: `unrouted ${method} ${path}` } })
  }

  readonly machinesInstalledSoon = new Set<string>()

  find(idOrName: string): FakeMachine | undefined {
    return this.machineStates.get(idOrName) ?? [...this.machineStates.values()].find(m => m.name === idOrName)
  }

  spawnOperation(machineId: string, state: string, machineOverride?: Record<string, unknown>): Response {
    this.nextOpId++
    const opId = `op_${this.nextOpId}`
    const op = {
      id: opId,
      machineId,
      state,
      error: null,
      machine: machineOverride ?? machineJson(this.machineStates.get(machineId)!),
    }
    this.ops.set(opId, op)
    return fakeResponse(202, op)
  }

  seedMachine(fields: Partial<FakeMachine> & { id: string }): FakeMachine {
    const { id, ...rest } = fields
    const machine: FakeMachine = {
      id,
      name: "agentproto-seeded",
      state: "running",
      runtime: { ready: true },
      metadata: { [AGENTPROTO_METADATA_KEY]: "1" },
      create: {},
      ...rest,
    }
    this.machineStates.set(machine.id, machine)
    return machine
  }

  private readonly machineStates: Map<string, FakeMachine> = new Map()

  runExec(body: FakeExec): FakeExec {
    const normalized: FakeExec = {
      ...body,
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      truncated: false,
    }
    return this.overrideExec !== null
      ? this.overrideExec(normalized)
      : this.defaultExecHandler(normalized)
  }

  defaultExecHandler(exec: FakeExec): FakeExec {
    const result = (partial: Partial<FakeExec>): FakeExec => ({ ...exec, ...partial })
    const cmd = exec.cmd
    if (cmd.includes("systemctl") || cmd.includes("daemon-reload")) {
      this.daemonInstalled = true
      return result({})
    }
    const tee = /sudo tee '([^']+)' > \/dev\/null/.exec(cmd)
    if (tee !== null && exec.stdin !== undefined) {
      const target = tee[1]!
      this.boxFiles.set(target, bufferOf(exec.stdin))
      if (target === ENV_FILE_PATH) {
        this.envFileWrites.push(exec.stdin)
        if (cmd.includes("sudo chmod 600 ")) this.envFileChmod = true
      } else if (target === SYSTEMD_UNIT_PATH) {
        this.unitFileWrites.push(exec.stdin)
      }
      return result({})
    }
    if (cmd.startsWith("sudo cat ")) {
      const env = this.boxFiles.get(ENV_FILE_PATH)
      return result({ stdout: env === undefined ? "" : decodeBytes(env) })
    }
    const grep = /^sudo grep '(?:\^)?([A-Z0-9_]+)=' /.exec(cmd)
    if (grep !== null) {
      const env = this.boxFiles.get(ENV_FILE_PATH)
      if (env === undefined) return result({ exitCode: 1, stdout: "" })
      const prefix = `${grep[1]}=`
      const lines = decodeBytes(env)
        .split("\n")
        .filter(line => line.startsWith(prefix))
      return lines.length > 0
        ? result({ stdout: `${lines.join("\n")}\n` })
        : result({ exitCode: 1, stdout: "" })
    }
    if (cmd.includes("npm i -g")) return result({})
    if (/^mkdir -p '[^']+' && base64 -d > '(.+)'/.test(cmd) && exec.stdin !== undefined) {
      const target = /base64 -d > '(.+)'/.exec(cmd)![1]!
      this.boxFiles.set(target, new Uint8Array(Buffer.from(exec.stdin, "base64")))
      return result({})
    }
    if (/^base64 -d >> '(.+)'/.test(cmd) && exec.stdin !== undefined) {
      const target = /base64 -d >> '(.+)'/.exec(cmd)![1]!
      const previous = this.boxFiles.get(target) ?? new Uint8Array(0)
      const addition = new Uint8Array(Buffer.from(exec.stdin, "base64"))
      const merged = new Uint8Array(previous.byteLength + addition.byteLength)
      merged.set(previous, 0)
      merged.set(addition, previous.byteLength)
      this.boxFiles.set(target, merged)
      return result({})
    }
    const dd = /^test -r '.+' && dd if='(.+)' ibs=(\d+) skip=(\d+) count=1 2>\/dev\/null \| base64 -w0$/.exec(cmd)
    if (dd !== null) {
      const [, target, chunkText, skipText] = dd
      const file = this.boxFiles.get(target!)
      if (file === undefined) return result({ exitCode: 1, stderr: `dd: cannot read '${target}'` })
      const chunkSize = Number(chunkText)
      const skip = Number(skipText)
      const slice = file.slice(skip * chunkSize, (skip + 1) * chunkSize)
      return result({ stdout: Buffer.from(slice).toString("base64") })
    }
    if (exec.envs !== undefined) return result({ stdout: `env:${exec.envs["FOO"] ?? ""}` })
    return result({ stdout: "ok" })
  }
}

function machineJson(machine: FakeMachine): Record<string, unknown> {
  return {
    id: machine.id,
    name: machine.name,
    state: machine.state,
    runtime: machine.runtime,
    metadata: machine.metadata,
    onTimeout: "kill",
    autoSuspendAfterSeconds: 0,
    timeoutSeconds: 3600,
  }
}

function bufferOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"))
}

function decodeBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

export function makeSpec(config: Record<string, unknown> = {}): SandboxSpec {
  return {
    provider: "instabox",
    id: "@o/sess-x",
    config: { apiKey: SENTINEL_API_KEY, ...config },
  } as unknown as SandboxSpec
}

export function makeBootOpts(env: Record<string, string> = { [CRED_ENV_KEY]: SENTINEL_SECRET }): SandboxBootOpts {
  return { env }
}

export async function bootOnce(
  api = new FakeApi(),
  config: Record<string, unknown> = {},
): Promise<BootedSandbox> {
  const stubbedFetch = api.buildFetch() as unknown as typeof fetch
  vi.stubGlobal("fetch", stubbedFetch)
  const booted = await instaboxSandboxProvider.boot(makeSpec(config), makeBootOpts())
  return booted
}

describe("boot happy path", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
