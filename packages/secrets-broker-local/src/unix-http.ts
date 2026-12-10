import http from "node:http"
import { BrokerError, type BrokerErrorCode } from "@agentproto/secrets/broker"

export interface UnixRequest {
  method: "GET" | "POST" | "DELETE"
  path: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
}

export interface UnixResponse {
  status: number
  text: string
}

/** One HTTP request over a unix socket. Never logs bodies. */
export function unixRequest(socketPath: string, r: UnixRequest): Promise<UnixResponse> {
  return new Promise((resolve, reject) => {
    const body = r.body === undefined ? undefined : Buffer.from(r.body)
    const req = http.request(
      {
        socketPath,
        method: r.method,
        path: r.path,
        agent: false,
        headers: { ...(r.headers ?? {}), ...(body ? { "content-length": String(body.length) } : {}) },
        timeout: r.timeoutMs ?? 10_000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (d: Buffer) => chunks.push(d))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
        res.on("error", reject)
      },
    )
    req.on("timeout", () => req.destroy(new Error("timeout")))
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(new BrokerError("unavailable", `broker socket unreachable (${e.code ?? e.message})`)),
    )
    if (body) req.write(body)
    req.end()
  })
}

function codeFor(status: number, message: string): BrokerErrorCode {
  if (/verrouill|locked/i.test(message)) return "locked"
  if (/garde anti-fuite|leak/i.test(message)) return "leak_guard"
  if (status === 404) return "not_found"
  if (status === 401 || status === 403 || status === 405) return "forbidden"
  if (status === 409) return "conflict"
  if (status >= 500) return "internal"
  return "invalid_argument"
}

/** JSON call; non-2xx become `BrokerError` carrying the daemon's message (never a value). */
export async function unixJson<T>(socketPath: string, r: UnixRequest): Promise<T> {
  const res = await unixRequest(socketPath, r)
  let parsed: unknown
  try {
    parsed = res.text ? JSON.parse(res.text) : {}
  } catch {
    parsed = undefined
  }
  if (res.status < 200 || res.status >= 300) {
    const fromBody =
      parsed && typeof parsed === "object" && "error" in parsed ? String((parsed as { error: unknown }).error) : ""
    const msg: string = fromBody || res.text.slice(0, 200) || `HTTP ${res.status}`
    throw new BrokerError(codeFor(res.status, msg), msg, res.status)
  }
  if (parsed === undefined) throw new BrokerError("internal", "broker returned non-JSON", res.status)
  return parsed as T
}
