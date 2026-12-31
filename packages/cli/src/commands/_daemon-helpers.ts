/**
 * Shared daemon-discovery and HTTP helpers for the CLI command files.
 *
 * Previously copy-pasted verbatim in browser.ts, tunnel.ts, and sessions.ts.
 * Extracted here so edits propagate to all three surfaces automatically.
 */
import { promises as fs } from "node:fs"
import { homedir, hostname, networkInterfaces } from "node:os"
import { resolve } from "node:path"
import http from "node:http"
import https from "node:https"
import {
  loadWorkspacesConfig,
  getActiveWorkspace,
} from "@agentproto/runtime/workspaces-config"
import { loadConfig } from "@agentproto/runtime/config"
import { readDaemonRegistry } from "@agentproto/runtime"
import type { SessionSpeed } from "@agentproto/runtime"
import { agentprotoHome, agentprotoHomeFor } from "@agentproto/runtime/agentproto-home"
import { insideDaemonSession, operatorCredentialHeaders, sessionTokenHeaders, startedByDaemon } from "@agentproto/runtime/operator-credential"
import { DEFAULT_DAEMON_PORT, InvalidDaemonTargetError, checkDaemonWriteHome, parseDaemonPort, resolveDaemonPort } from "../daemon-target.js"

/** Where a daemon's own entry lives, as the help messages say it. */
export const DAEMON_ENTRY_PATH = "$AGENTPROTO_HOME/daemons/<port>.json, else ~/.agentproto/daemons/<port>.json"

/**
 * The daemon's own entry for an endpoint, as a path a shell can take: `$AGENTPROTO_HOME` when set, else `~/.agentproto`, then `daemons/<port>.json`,
 * quoted when it holds a character a shell would split or expand. Never reads the file, never holds a token.
 */
export function daemonEntryPathFor(url: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  let port = ""
  try {
    const u = new URL(url)
    port = u.port || (u.protocol === "https:" ? "443" : "80")
  } catch {
    port = String(DEFAULT_DAEMON_PORT)
  }
  const path = resolve(agentprotoHomeFor(env, home), "daemons", `${port}.json`)
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`
}

export interface DaemonEndpoint {
  url: string
  token?: string
  /** Path of the runtime.json the endpoint came from. Undefined when
   *  the endpoint came from env vars. */
  sourcePath?: string
}

export interface DaemonDiscoveryReport {
  /** First live endpoint, if any. */
  found: DaemonEndpoint | null
  /** runtime.json files we walked past because their PID was dead. */
  stale: Array<{ path: string; pid: number | null; mtime: Date | null }>
}

export interface RuntimeJsonRead {
  /** Resolved live endpoint, or null when the file is missing /
   *  malformed / has a dead PID. */
  endpoint: DaemonEndpoint | null
  /** Set when the file exists but the PID is dead — caller can list
   *  this to the user as a cleanup suggestion. */
  stale?: { path: string; pid: number | null; mtime: Date | null }
}

/** The addresses and the name of this machine. Injected by tests. */
export interface MachineAddresses {
  addresses: readonly string[]
  hostname: string
}

export function realMachine(): MachineAddresses {
  const addresses: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) addresses.push(i.address)
  return { addresses, hostname: hostname() }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])
const WILDCARD_BINDS = new Set(["0.0.0.0", "::", ""])
const bareHost = (h: string): string => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "")

/**
 * The host is this machine's, as far as a daemon bound to `bind` (read as 127.0.0.1 when the entry records none) can be reached there:
 * - a loopback bind is reached by a loopback host only;
 * - a bind to every interface (`0.0.0.0`, `::`) is reached by a loopback host, by the wildcard host itself (the URL of a discovered daemon is built
 *   from its bind), by an address of this machine and by its name (with or without `.local`);
 * - any other bind is reached by that address only, never by loopback.
 */
export function isLocalAddress(rawHost: string, bind: unknown, machine: MachineAddresses): boolean {
  const host = bareHost(rawHost)
  if (host === "") return false
  const b = typeof bind === "string" ? bareHost(bind) : "127.0.0.1"
  if (WILDCARD_BINDS.has(b)) {
    if (LOOPBACK_HOSTS.has(host) || (host !== "" && WILDCARD_BINDS.has(host))) return true
    if (machine.addresses.some(a => bareHost(a) === host)) return true
    const name = machine.hostname.toLowerCase().replace(/\.local$/, "")
    return host === name || host === `${name}.local`
  }
  if (LOOPBACK_HOSTS.has(b)) return LOOPBACK_HOSTS.has(host)
  return host === b
}

/**
 * The token of the central registry entry for the daemon at `url`: same port, a live pid, a local address (loopback, or the bind the entry
 * records). `undefined` when no entry fits: a token is never handed to another daemon's address.
 */
export async function registryTokenFor(url: string, machine: MachineAddresses = realMachine()): Promise<string | undefined> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (!parsed.port) return undefined
  const registry = await readDaemonRegistry().catch(() => [])
  for (const { meta } of registry) {
    if (String(meta.port) !== parsed.port) continue
    if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) continue
    if (!isLocalAddress(parsed.hostname, meta.bind, machine)) continue
    if (typeof meta.token === "string" && meta.token) return meta.token
  }
  return undefined
}

/** An endpoint read from a runtime.json that carries no token takes the one of the registry entry for its port. */
async function withRegistryToken(ep: DaemonEndpoint): Promise<DaemonEndpoint> {
  if (ep.token) return ep
  const token = await registryTokenFor(ep.url)
  return token ? { ...ep, token } : ep
}

async function explicitTargetToken(url: string): Promise<string | undefined> {
  let token: string | undefined = process.env.AGENTPROTO_DAEMON_TOKEN
  // No token in the environment: the registry entry of this port (a local address only), then the workspaces' own files.
  if (!token) token = await registryTokenFor(url)
  // Only a local address walks the workspaces: a token is never looked for on behalf of a remote URL.
  let local = false
  try {
    local = isLocalAddress(new URL(url).hostname, "0.0.0.0", realMachine())
  } catch {
    local = false
  }
  if (!token && local) {
    // Walk every registered workspace looking for a runtime.json
    // whose url matches — that gives us the matching token without
    // forcing the user to copy it manually.
    const config = await loadWorkspacesConfig().catch(() => null)
    if (config) {
      for (const ws of config.workspaces) {
        const ep = await readRuntimeJsonWithStatus(ws.path)
        if (ep.endpoint && ep.endpoint.url === url && ep.endpoint.token) {
          token = ep.endpoint.token
          break
        }
      }
    }
  }
  return token
}

export async function discoverDaemon(): Promise<DaemonDiscoveryReport> {
  // Env overrides win on URL. The token is OPTIONAL via env: when
  // only the URL is set, we still try to find a matching runtime.json
  // on disk so mutating routes don't 401 just because the user
  // (or `serve --interactive`) forgot to forward the token.
  if (process.env.AGENTPROTO_DAEMON_URL) {
    const url = process.env.AGENTPROTO_DAEMON_URL.replace(/\/+$/, "")
    const token = await explicitTargetToken(url)
    return {
      found: { url, ...(token ? { token } : {}) },
      stale: [],
    }
  }
  // An explicit AGENTPROTO_DAEMON_PORT names the daemon target outright (same
  // precedence as `serve`), so never fall back to a daemon on another port.
  const envPortRaw = process.env.AGENTPROTO_DAEMON_PORT
  if (envPortRaw !== undefined && envPortRaw.trim() !== "") {
    const port = parseDaemonPort(envPortRaw)
    if (port === undefined) throw new InvalidDaemonTargetError(`invalid AGENTPROTO_DAEMON_PORT "${envPortRaw}" (must be 1–65535)`)
    const url = `http://127.0.0.1:${port}`
    const token = await explicitTargetToken(url)
    return {
      found: { url, ...(token ? { token } : {}) },
      stale: [],
    }
  }
  // Explicit ~/.agentproto/runtime.json next. Every `agentproto <verb>
  // --help` documents this as THE discovery file, but the resolver never
  // actually read it — only the central registry and per-workspace
  // runtime.json files. So a user who dropped one there to pin an
  // endpoint was silently ignored. Honor it when present and live (an
  // explicit hand-placed file should win over auto-discovery); PID
  // liveness keeps a leftover from hijacking a running daemon.
  const registryStale: DaemonDiscoveryReport["stale"] = []
  const homeRead = await readHomeRuntimeJson()
  if (homeRead.endpoint) {
    return { found: await withRegistryToken(homeRead.endpoint), stale: [] }
  }
  if (homeRead.stale) registryStale.push(homeRead.stale)
  // Central daemon registry (~/.agentproto/daemons/<port>.json). This is
  // workspace-independent, so it finds a daemon launched from ANY cwd —
  // including tunnel mode and repo checkouts whose workspace isn't
  // registered in workspaces.json.
  //
  // Entries arrive newest-first by mtime, but "newest" is the wrong
  // tie-breaker: a short-lived transient daemon (an ephemeral
  // `agentproto-runtime` bound to a random port in a temp workspace)
  // writes a NEWER entry than the long-running `agentproto serve` daemon
  // the user actually declared in config.json. Taking the newest live one
  // hands every CLI call to the transient — and once it dies, to a dead
  // port whose PID may still read as alive (PID reuse) — instead of the
  // live serve daemon. So prefer the entry whose port matches
  // config.json's declared serve port, then fall back to newest-first.
  const cfg = await loadConfig().catch(() => null)
  let declaredPort = DEFAULT_DAEMON_PORT
  try {
    declaredPort = resolveDaemonPort({
      env: process.env,
      ...(typeof cfg?.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}),
    }).port
  } catch {
    declaredPort = cfg?.daemon?.port ?? DEFAULT_DAEMON_PORT
  }
  const registry = await readDaemonRegistry().catch(() => [])
  const ordered = [
    ...registry.filter(e => e.meta.port === declaredPort),
    ...registry.filter(e => e.meta.port !== declaredPort),
  ]
  for (const entry of ordered) {
    const { meta, path } = entry
    if (typeof meta.port !== "number") continue
    if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) {
      registryStale.push({ path, pid: meta.pid, mtime: entry.mtime })
      continue
    }
    return {
      found: {
        url: `http://${typeof meta.bind === "string" ? meta.bind : "127.0.0.1"}:${meta.port}`,
        sourcePath: path,
        ...(typeof meta.token === "string" ? { token: meta.token } : {}),
      },
      stale: registryStale,
    }
  }
  const config = await loadWorkspacesConfig().catch(() => null)
  if (!config) return { found: null, stale: registryStale }
  const candidates = [
    getActiveWorkspace(config),
    ...config.workspaces,
  ].filter(
    (w, i, arr): w is NonNullable<typeof w> =>
      !!w && arr.findIndex(x => x?.slug === w.slug) === i,
  )
  const stale: DaemonDiscoveryReport["stale"] = [...registryStale]
  for (const w of candidates) {
    const result = await readRuntimeJsonWithStatus(w.path)
    if (result.endpoint) {
      return { found: await withRegistryToken(result.endpoint), stale }
    }
    if (result.stale) {
      stale.push(result.stale)
    }
  }
  return { found: null, stale }
}

/**
 * The home's own runtime.json: `$AGENTPROTO_HOME/runtime.json` when that is set (a daemon given its own home never reads the default one),
 * else `~/.agentproto/runtime.json`.
 */
export function readHomeRuntimeJson(): Promise<RuntimeJsonRead> {
  return readRuntimeFile(resolve(agentprotoHome(), "runtime.json"))
}

export async function readRuntimeJsonWithStatus(workspacePath: string): Promise<RuntimeJsonRead> {
  return readRuntimeFile(resolve(workspacePath, ".agentproto", "runtime.json"))
}

async function readRuntimeFile(path: string): Promise<RuntimeJsonRead> {
  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(path)
  } catch {
    return { endpoint: null } // ENOENT, etc.
  }
  let raw: string
  try {
    raw = await fs.readFile(path, "utf8")
  } catch {
    return { endpoint: null }
  }
  let parsed: { port?: number; bind?: string; token?: string; pid?: number }
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { endpoint: null }
  }
  if (typeof parsed.port !== "number") return { endpoint: null }
  // Liveness check — when the daemon dies without graceful shutdown
  // (kill -9, crash, reboot), its runtime.json lingers on disk with
  // a now-stale token. Trusting that token against a freshly-booted
  // daemon (same port, new token) produces a 401 the user can't
  // easily debug. process.kill(pid, 0) returns true when the process
  // exists, throws ESRCH otherwise — costs nothing, fixes the
  // "I have leftover runtime.json files" footgun.
  if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
    return {
      endpoint: null,
      stale: {
        path,
        pid: parsed.pid ?? null,
        mtime: stat.mtime ?? null,
      },
    }
  }
  return {
    endpoint: {
      url: `http://${parsed.bind ?? "127.0.0.1"}:${parsed.port}`,
      sourcePath: path,
      ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
    },
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    // Signal 0 doesn't deliver — it just checks for the process'
    // existence. EPERM would mean "exists but you don't own it";
    // treat any non-throw as alive.
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM") return true // exists, we just can't signal
    return false // ESRCH (no such process) and anything else → dead
  }
}

/**
 * Pretty-print a "no daemon found" error. When stale runtime.json
 * files exist, list them with their dead pid + age.
 */
export function printNoDaemonError(report: DaemonDiscoveryReport, verb: string, write: (text: string) => void = text => void process.stderr.write(text)): void {
  const lines: string[] = [
    `${verb}: no daemon found.`,
    `  Start one with \`agentproto serve\` or set AGENTPROTO_DAEMON_URL.`,
  ]
  if (report.stale.length > 0) {
    lines.push(
      ``,
      `  found ${report.stale.length} stale runtime.json file(s) (PID dead):`,
    )
    for (const s of report.stale) {
      const age = s.mtime ? humaniseDelta(Date.now() - s.mtime.getTime()) : "?"
      lines.push(`    ${s.path}  (pid=${s.pid ?? "?"} · ${age} old)`)
    }
    lines.push(
      ``,
      `  these confuse discovery — delete them and re-run:`,
      ...report.stale.map(s => `    rm ${s.path}`),
    )
  }
  write(lines.join("\n") + "\n")
}

/** Cap for the raw HTTP error body when it doesn't parse as JSON with a
 *  `message` field. High enough that the daemon's bounded, hand-authored
 *  error messages (auth hints, etc.) survive intact — see the
 *  `missing_auth_credential` hint this was raised for. */
const MAX_RAW_ERROR_BODY_LENGTH = 2000

/**
 * Build the Error a failed daemon HTTP call rejects with.
 *
 * The daemon's JSON error bodies carry an already-bounded, human-authored
 * `message` — when the body parses as JSON with one, keep the body intact
 * (not just the `message` field) so it survives in full AND callers like
 * `describeSpawnFailure` (sessions.ts) that key off the JSON `error` code
 * keep working unchanged. Only fall back to a capped raw-body slice (with
 * a visible truncation marker) when the body isn't JSON, or has no usable
 * `message`.
 *
 * Shared by httpPostJson / httpGetJson / httpDelete so a fix here reaches
 * every daemon HTTP error the CLI surfaces.
 */
export function formatHttpError(status: number, raw: string): Error {
  const trimmed = raw.trim()
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { message?: unknown }
      if (typeof parsed.message === "string" && parsed.message.length > 0) {
        return new Error(`HTTP ${status}: ${trimmed}`)
      }
    } catch {
      // not JSON, or no usable `message` — fall through to the raw-body cap
    }
  }
  const body =
    raw.length > MAX_RAW_ERROR_BODY_LENGTH
      ? `${raw.slice(0, MAX_RAW_ERROR_BODY_LENGTH)}…[truncated]`
      : raw
  return new Error(`HTTP ${status}: ${body}`)
}

/**
 * Turn a daemon HTTP error message (the `HTTP <status>: <json>` string
 * {@link formatHttpError} builds) into the line a person reads: the daemon's
 * own `message` first, unescaped, then the error code(s) and the status on a
 * trailing line so they stay visible for bug reports.
 *
 * Display-only: `formatHttpError` keeps the raw body in `err.message`
 * because callers parse it (error-code special cases, `--json` output), so
 * apply this where the error is printed for a human. Anything that is not a
 * daemon JSON error with a usable `message` is returned unchanged.
 *
 * A driver config error the daemon wraps as
 * `agent_start: spawn failed — [<code> at <path>] <text>` is unwrapped to
 * `<text>`, its `<code>` joining the trailing line.
 */
export function describeDaemonError(msg: string): string {
  const m = /^HTTP (\d{3}):\s*([\s\S]*)$/.exec(msg)
  if (!m) return msg
  let body: { error?: unknown; message?: unknown }
  try {
    body = JSON.parse(m[2]!.trim()) as { error?: unknown; message?: unknown }
  } catch {
    return msg
  }
  if (!body || typeof body !== "object") return msg
  if (typeof body.message !== "string" || body.message.trim() === "") return msg
  let text = body.message.trim()
  const codes: string[] = []
  if (typeof body.error === "string" && body.error) codes.push(body.error)
  else if (body.error && typeof body.error === "object") {
    const code = (body.error as { code?: unknown }).code
    if (typeof code === "string" && code) codes.push(code)
  }
  const wrapped = /^agent_start: spawn failed — \[([A-Za-z0-9_.-]+) at [^\]]*\]\s*/.exec(text)
  if (wrapped && wrapped[0].length < text.length) {
    if (!codes.includes(wrapped[1]!)) codes.push(wrapped[1]!)
    text = text.slice(wrapped[0].length)
  }
  if (codes.includes("operator_proof_required") && (insideDaemonSession() || startedByDaemon())) {
    text += "\nThe daemon started this terminal or process, so it does not sign as the operator. Run the command in a terminal you opened yourself."
  }
  return `${text}\n  (${[...codes, `HTTP ${m[1]}`].join(", ")})`
}

export async function httpPostJson<T>(
  url: string,
  body: unknown,
  token?: string,
  opts?: { signal?: AbortSignal },
): Promise<T> {
  const homeCheck = await checkDaemonWriteHome(url, {}, "write")
  if (!homeCheck.ok) throw new Error(homeCheck.message)
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = Buffer.from(JSON.stringify(body), "utf8")
    const lib = u.protocol === "https:" ? https : http
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "content-length": payload.byteLength.toString(),
    }
    if (token) headers.authorization = `Bearer ${token}`
    Object.assign(headers, loopbackOperatorHeaders(url, "POST", payload, headers))
    const req = lib.request(u, { method: "POST", headers, ...(opts?.signal ? { signal: opts.signal } : {}) }, res => {
      let raw = ""
      res.setEncoding("utf8")
      res.on("data", c => (raw += c))
      res.on("end", () => {
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) {
          reject(formatHttpError(status, raw))
          return
        }
        try {
          resolve(JSON.parse(raw) as T)
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
    req.on("error", reject)
    req.write(payload)
    req.end()
  })
}

export function httpGetJson<T = unknown>(
  url: string,
  opts?: { signal?: AbortSignal; token?: string },
): Promise<T> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const lib = u.protocol === "https:" ? https : http
    const headers: Record<string, string> = {}
    if (opts?.token) headers.authorization = `Bearer ${opts.token}`
    lib
      .get(u, { signal: opts?.signal, ...(Object.keys(headers).length > 0 ? { headers } : {}) }, res => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", c => (body += c))
        res.on("end", () => {
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            reject(formatHttpError(status, body))
            return
          }
          try {
            resolve(JSON.parse(body) as T)
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)))
          }
        })
      })
      .on("error", reject)
  })
}

export function humaniseDelta(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`
  return `${Math.floor(ms / 86_400_000)}d`
}

/**
 * Minimal PATCH that returns status + parsed body without throwing on a
 * non-2xx response — used by callers where a non-2xx reply (e.g. a
 * rev-CAS 409 conflict, or a 404) is a FIRST-CLASS reply to render, not
 * an error to unwind through a rejected promise. Shares the same
 * request-building shape as `httpPostJson`; only the method and the
 * throw-vs-resolve behaviour differ.
 */
export async function httpPatchRaw(
  url: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; body: unknown }> {
  const homeCheck = await checkDaemonWriteHome(url, {}, "write")
  if (!homeCheck.ok) throw new Error(homeCheck.message)
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = Buffer.from(JSON.stringify(body), "utf8")
    const lib = u.protocol === "https:" ? https : http
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "content-length": payload.byteLength.toString(),
    }
    if (token) headers.authorization = `Bearer ${token}`
    Object.assign(headers, loopbackOperatorHeaders(url, "PATCH", payload, headers))
    const req = lib.request(u, { method: "PATCH", headers }, res => {
      let raw = ""
      res.setEncoding("utf8")
      res.on("data", c => (raw += c))
      res.on("end", () => {
        let parsed: unknown = {}
        try {
          parsed = raw ? JSON.parse(raw) : {}
        } catch {
          parsed = { raw }
        }
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on("error", reject)
    req.write(payload)
    req.end()
  })
}

export async function httpDelete<T>(url: string, token?: string): Promise<T> {
  const homeCheck = await checkDaemonWriteHome(url, {}, "write")
  if (!homeCheck.ok) throw new Error(homeCheck.message)
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const lib = u.protocol === "https:" ? https : http
    const headers: Record<string, string> = {}
    if (token) headers.authorization = `Bearer ${token}`
    Object.assign(headers, loopbackOperatorHeaders(url, "DELETE", undefined, headers))
    const req = lib.request(u, { method: "DELETE", headers }, res => {
      let raw = ""
      res.setEncoding("utf8")
      res.on("data", (c: string) => { raw += c })
      res.on("end", () => {
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) {
          reject(formatHttpError(status, raw))
          return
        }
        try {
          resolve(raw ? (JSON.parse(raw) as T) : ({} as T))
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
    req.on("error", reject)
    req.end()
  })
}

/**
 * The operator proof header for one call to the daemon on this machine: a
 * proof bound to this request, never the secret itself, read from the file at
 * call time. Nothing for a non-loopback URL, from inside a daemon-launched
 * session (which sends its session token instead, when it has one), or when
 * the file cannot be read.
 */
export function loopbackOperatorHeaders(url: string, method: string, body?: string | Uint8Array, headers?: unknown): Record<string, string> {
  // Inside a session that has a token file the call carries the session token (never the operator proof: that
  // client returns nothing from inside a session); anywhere else only the proof can apply.
  return { ...operatorCredentialHeaders({ url, method, body }), ...sessionTokenHeaders({ url, headers }) }
}

/**
 * `fetch` to the daemon on this machine with the operator proof added (see
 * `loopbackOperatorHeaders`). The one place the CLI's direct daemon calls get
 * their proof; a call that carries a string or byte body is signed for that body; a body it cannot hash gets no proof.
 */
export async function daemonFetch(url: string, init: RequestInit = {}, opts: { homeChecked?: boolean } = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase()
  // `homeChecked`: the caller already ran the foreign-home check (or knows the call only reads).
  if (opts.homeChecked !== true && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const homeCheck = await checkDaemonWriteHome(url, {}, method.toLowerCase())
    if (!homeCheck.ok) throw new Error(homeCheck.message)
  }
  const body = init.body
  // A string or byte body is signed for its content; no body is signed as empty. Any other kind
  // (stream, form data, blob) cannot be hashed here, so it goes out with no proof.
  const hashable = body === undefined || body === null || typeof body === "string" || ArrayBuffer.isView(body) || body instanceof ArrayBuffer
  const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : ArrayBuffer.isView(body) ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : undefined
  // The session token does not depend on the body: it goes out with any body shape.
  const extra = hashable ? loopbackOperatorHeaders(url, init.method ?? "GET", typeof body === "string" ? body : bytes, init.headers) : sessionTokenHeaders({ url, headers: init.headers })
  if (Object.keys(extra).length === 0) return fetch(url, init)
  const headers = new Headers(init.headers)
  for (const [k, v] of Object.entries(extra)) headers.set(k, v)
  return fetch(url, { ...init, headers })
}

/**
 * Headers for a WebSocket upgrade to the daemon: the bearer when there is one,
 * plus a proof for this exact URL. Call it again for every (re)connection, a
 * proof is short-lived.
 */
export function daemonWsHeaders(wsUrl: string, token?: string): Record<string, string> {
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...loopbackOperatorHeaders(wsUrl, "GET") }
}

/**
 * A measured rate as a table cell, one decimal like the JSON carries it (a
 * column that rounded 126.6 to 127 would disagree with `session_usage` about
 * the same session). `undefined` is not 0: an unmeasured rate renders as "-",
 * so a column never claims a speed it does not have.
 */
export function formatTokensPerSec(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return "-"
  return rate.toFixed(1)
}

/**
 * A session's throughput in one line, for `sessions show` and
 * `sessions speed`: each rate with the coverage that says how much of the
 * matching token count it actually covers, and the share of turn time spent
 * generating. A missing rate reads `n.d.` with its coverage, never 0 — a
 * wall that no delta crossed means the category was not measured, not that
 * the model produced nothing.
 */
export function describeSessionSpeed(speed: SessionSpeed | undefined): string {
  if (speed === undefined) {
    return "not measured (this session's turns were never timed, or its adapter reported no tokens)"
  }
  const rate = (n: number | undefined): string =>
    n === undefined ? "n.d." : `${formatTokensPerSec(n)} tok/s`
  const coverage = (c: number | undefined): string =>
    c === undefined ? "" : ` (${Math.round(c * 100)}% covered)`
  const parts = [
    `${rate(speed.outputTokensPerSec)} out`,
    `${rate(speed.textTokensPerSec)} text${coverage(speed.textCoverage)}`,
    `${rate(speed.reasoningTokensPerSec)} reasoning${coverage(speed.reasoningCoverage)}`,
  ]
  if (speed.genShare !== undefined) {
    parts.push(`${Math.round(speed.genShare * 100)}% of turn time generating`)
  }
  return parts.join(" · ")
}
