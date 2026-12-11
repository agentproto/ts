import http from "node:http"
import { BrokerError, type BrokerErrorCode } from "@agentproto/secrets/broker"

export interface UnixRequest {
  method: "GET" | "POST" | "DELETE"
  path: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
  /** Cap on the response body (default 8 MiB). */
  maxBytes?: number
  /** Kept for callers; error text is always opaque. */
  opaqueErrors?: boolean
}

export interface UnixResponse {
  status: number
  text: string
}

/** One HTTP request over a unix socket. Never logs bodies. */
export function unixRequest(socketPath: string, r: UnixRequest): Promise<UnixResponse> {
  return new Promise((resolve, reject) => {
    const body = r.body === undefined ? undefined : Buffer.from(r.body)
    const maxBytes = r.maxBytes ?? 8 * 1024 * 1024
    const deadlineMs = (r.timeoutMs ?? 10_000) * 3
    let settled = false
    let req: http.ClientRequest | undefined
    const fail = (e: BrokerError) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      req?.destroy()
      reject(e)
    }
    const deadline = setTimeout(() => fail(new BrokerError("unavailable", "broker request deadline exceeded")), deadlineMs)
    try {
      req = http.request(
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
        let size = 0
        res.on("data", (d: Buffer) => {
          size += d.length
          if (size > maxBytes) return fail(new BrokerError("internal", "broker response too large"))
          chunks.push(d)
        })
        res.on("end", () => {
          if (settled) return
          settled = true
          clearTimeout(deadline)
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })
        })
        res.on("error", () => fail(new BrokerError("unavailable", "broker response error")))
        res.on("close", () => {
          if (!res.complete) fail(new BrokerError("unavailable", "broker connection closed mid-response"))
        })
      },
    )
    const sent = req
    sent.on("timeout", () => sent.destroy(new Error("timeout")))
    // Transport errors expose the error code only, never a path or message text.
    sent.on("error", (e: NodeJS.ErrnoException) =>
      fail(new BrokerError("unavailable", `broker socket unreachable (${e.code ?? "error"})`)),
    )
    if (body) sent.write(body)
    sent.end()
    } catch {
      // e.g. an invalid header value: http.request throws synchronously, before any socket exists.
      fail(new BrokerError("invalid_argument", "broker request could not be built"))
    }
  })
}

function codeFor(status: number, message: string): BrokerErrorCode {
  if (/(^|[^a-z])(locked|verrouill)/i.test(message)) return "locked"
  if (/garde anti-fuite|leak[-_ ]guard/i.test(message)) return "leak_guard"
  if (status === 404) return "not_found"
  if (status === 401 || status === 403 || status === 405) return "forbidden"
  if (status === 409) return "conflict"
  if (status >= 500) return "internal"
  return "invalid_argument"
}

/**
 * JSON call; non-2xx become `BrokerError`. The daemon's text is read only to pick a
 * code and is never copied into the error: the message is fixed per status, so a
 * value echoed by the daemon cannot reach a caller or a log through it.
 */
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
    const code = codeFor(res.status, msg)
    throw new BrokerError(code, `broker refused the request (${code}, HTTP ${res.status})`, res.status)
  }
  if (parsed === undefined) throw new BrokerError("internal", "broker returned non-JSON", res.status)
  return parsed as T
}
