import type { SandboxBootOpts, SandboxSpec } from "@agentproto/sandbox"

export const SENTINEL_API_KEY = "gk_sentinel_DO_NOT_ECHO"
export const SENTINEL_SECRET = "sk-sentinel-secret-xyz"
export const HOST_SUFFIX = ".gaara.run"

export interface FakeBox {
  id: string
  state: string
  at_stop: string
  auto_stop: number
  labels: Record<string, string>
  files: Map<string, string>
  ports: { port: number; access: string; url: string }[]
  daemonUp: boolean
}

export interface RecordedRequest {
  method: string
  path: string
  body: Record<string, unknown> | undefined
  headers: Record<string, string>
}

interface ShellResult {
  stdout: string
  stderr: string
  exit_code: number
  timed_out?: boolean
}

function reply(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
  } as unknown as Response
}

/** In-memory Gaara API plus a tiny shell for the command shapes the provider builds. */
export class FakeGaara {
  readonly boxes = new Map<string, FakeBox>()
  readonly requests: RecordedRequest[] = []
  readonly scripts: string[] = []
  readonly deleted: string[] = []
  /** Error to answer the next create with. */
  createError: { status: number; code: string } | undefined
  /** Scripted answers, tried before the emulation. */
  override: ((script: string) => ShellResult | undefined) | undefined
  private readonly commands = new Map<string, ShellResult>()
  private sequence = 0

  fetch = (async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.hostname.endsWith(HOST_SUFFIX)) {
      const box = [...this.boxes.values()].find(b => url.hostname.startsWith(`${b.id}-`))
      return reply(box?.daemonUp && box.state === "running" ? 200 : 502, { status: "ok" })
    }
    const method = init?.method ?? "GET"
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    this.requests.push({
      method,
      path: url.pathname + url.search,
      body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    })
    const [, , , id, action, sub] = url.pathname.split("/")

    if (id === undefined) {
      if (method === "GET") {
        const wanted = url.searchParams.getAll("label")
        const sandboxes = [...this.boxes.values()].filter(b =>
          wanted.every(l => `${l.split(":")[0]}:${b.labels[l.split(":")[0] ?? ""]}` === l),
        )
        return reply(200, { sandboxes })
      }
      if (this.createError) {
        const { status, code } = this.createError
        this.createError = undefined
        return reply(status, { code, error: "nope" })
      }
      const box: FakeBox = {
        id: `box-${++this.sequence}`,
        state: "running",
        at_stop: String(body?.at_stop ?? "keep"),
        auto_stop: Number(body?.auto_stop),
        labels: (body?.labels ?? {}) as Record<string, string>,
        files: new Map(),
        ports: [],
        daemonUp: false,
      }
      this.boxes.set(box.id, box)
      return reply(201, box)
    }

    const box = this.boxes.get(id)
    if (method === "DELETE" && action === undefined) {
      if (box) this.deleted.push(id)
      this.boxes.delete(id)
      return reply(200, { ok: true })
    }
    if (!box) return reply(404, { code: "not_found", error: "Not found" })
    switch (action) {
      case undefined:
        return reply(200, box)
      case "freeze":
        box.state = "paused"
        return reply(200, box)
      case "wake":
      case "start":
      case "restart":
        box.state = "running"
        return reply(200, box)
      case "auto-stop":
        box.auto_stop = Number(body?.auto_stop)
        return reply(200, box)
      case "ports": {
        if (method === "PUT") {
          const port = { port: Number(sub), access: "public", url: `https://${id}-${sub}${HOST_SUFFIX}/` }
          box.ports.push(port)
          return reply(200, port)
        }
        return reply(200, { ports: box.ports, supported: true })
      }
      case "files":
        box.files.set(String(body?.path), String(body?.content))
        return reply(200, { written: true })
      case "exec":
        return reply(200, this.shell(box, (body?.command as string[])[2] ?? ""))
      case "commands": {
        if (method === "POST" && sub === undefined) {
          this.commands.set(String(body?.command_id), this.shell(box, (body?.command as string[])[2] ?? ""))
          return reply(202, { state: "running" })
        }
        const done = this.commands.get(String(sub))
        if (!done) return reply(404, { code: "command_not_found", error: "no" })
        return reply(200, {
          state: "finished",
          stdout: Buffer.from(done.stdout).toString("base64"),
          stderr: Buffer.from(done.stderr).toString("base64"),
          next_stdout: done.stdout.length,
          next_stderr: done.stderr.length,
          skipped: 0,
          exit_code: done.exit_code,
          timed_out: done.timed_out === true,
          end_reason: done.timed_out ? "time_limit" : "exited",
        })
      }
      default:
        return reply(404, { code: "not_found", error: "Not found" })
    }
  }) as typeof fetch

  private shell(box: FakeBox, script: string): ShellResult {
    this.scripts.push(script)
    const ok = (stdout = ""): ShellResult => ({ stdout, stderr: "", exit_code: 0 })
    const scripted = this.override?.(script)
    if (scripted) return scripted

    if (script === `printf %s "$HOME"`) return ok("/home/user")
    if (script.includes("setsid nohup")) {
      box.daemonUp = true
      return ok()
    }
    if (script.startsWith("grep ")) {
      const path = /'([^']+)' \|\| true$/.exec(script)?.[1] ?? ""
      const line = box.files.get(path)?.split("\n").find(l => l.startsWith("AGENTPROTO_AUTH_TOKEN="))
      return ok(line ? `${line}\n` : "")
    }
    const read = /^test -f '([^']+)'[\s\S]* skip=(\d+) /.exec(script)
    if (read) {
      const content = box.files.get(read[1] ?? "")
      if (content === undefined) return { stdout: "", stderr: "", exit_code: 1 }
      const chunk = 700 * 1024
      const start = Number(read[2]) * chunk
      return ok(Buffer.from(content, "latin1").subarray(start, start + chunk).toString("base64"))
    }
    const write = /cat (.+?) \| base64 -d > '([^']+)'/.exec(script)
    if (write) {
      const parts = (write[1] ?? "").split(" ")
      const encoded = parts.map(p => box.files.get(p) ?? "").join("")
      box.files.set(write[2] ?? "", Buffer.from(encoded, "base64").toString("latin1"))
      for (const part of parts) box.files.delete(part)
    }
    return ok()
  }
}

export function makeSpec(config: Record<string, unknown> = {}): SandboxSpec {
  return { provider: "gaara", config: { apiKey: SENTINEL_API_KEY, ...config } } as SandboxSpec
}

export function makeBootOpts(): SandboxBootOpts {
  return { env: { OPENROUTER_API_KEY: SENTINEL_SECRET } }
}
