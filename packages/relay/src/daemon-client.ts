/**
 * Thin HTTP(S)/WS client for the ONE thing this relay needs from an
 * agentproto daemon: "is my configured target session alive, and can I
 * push text into it." Talks to the daemon purely over its public
 * REST/WS surface — this package is not an MCP client and does not
 * link against @agentproto/runtime.
 */

import { readFile } from "node:fs/promises"
import { homedir, hostname, networkInterfaces } from "node:os"
import { join, resolve } from "node:path"
import WebSocket from "ws"

export interface SessionAliveResult {
  ok: boolean
  /** Canonical session id, resolved from id-or-name by the daemon. */
  id?: string
  status?: string
  /** Present when ok is false — human-readable cause. */
  reason?: string
}

export interface DeliveryResult {
  ok: boolean
  status?: number
  message?: string
}

const DEAD_STATUSES = new Set(["exited", "killed", "error"])

/**
 * GET /sessions/:id — resolves id-or-name to a canonical session, and
 * confirms it's actually alive (not exited/killed/errored, process
 * still running). Read-only route, no daemon auth token needed.
 */
export async function checkSessionAlive(
  daemonUrl: string,
  target: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionAliveResult> {
  let res: Response
  try {
    res = await fetchImpl(`${daemonUrl}/sessions/${encodeURIComponent(target)}`, {
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    return {
      ok: false,
      reason: `could not reach daemon at ${daemonUrl}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (res.status === 404) {
    return { ok: false, reason: `no session "${target}" on the daemon` }
  }
  if (!res.ok) {
    return { ok: false, reason: `daemon returned HTTP ${res.status} for GET /sessions/${target}` }
  }
  let desc: { id?: unknown; status?: unknown; processAlive?: unknown }
  try {
    desc = (await res.json()) as { id?: unknown; status?: unknown; processAlive?: unknown }
  } catch {
    return { ok: false, reason: "daemon returned a non-JSON session descriptor" }
  }
  if (typeof desc.id !== "string") {
    return { ok: false, reason: "daemon's session descriptor is missing an id" }
  }
  const status = typeof desc.status === "string" ? desc.status : undefined
  if (status && DEAD_STATUSES.has(status)) {
    return { ok: false, id: desc.id, status, reason: `session "${target}" has status "${status}"` }
  }
  if (desc.processAlive === false) {
    return { ok: false, id: desc.id, status, reason: `session "${target}" process is not alive` }
  }
  return { ok: true, id: desc.id, status }
}

interface RegistryMetaLike {
  pid?: unknown
  token?: unknown
  port?: unknown
  bind?: unknown
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * A daemon publishes its per-boot bearer token in two places (see
 * @agentproto/runtime's agentproto-dir.ts): a workspace-scoped
 * `<workspace>/.agentproto/runtime.json`, and a workspace-independent
 * `<home>/daemons/<port>.json` (`$AGENTPROTO_HOME`, else `~/.agentproto`).
 * The central one is keyed purely by port, so we check it first; the workspace
 * one requires an extra round trip to /health to learn the workspace path, and
 * may carry no token, so it is the fallback.
 *
 * A token is only handed back for the daemon at `daemonUrl`: a local address
 * (loopback, or the bind the entry records), a port that matches the entry, and
 * a live pid.
 */
export async function resolveDaemonToken(
  daemonUrl: string,
  opts: { fetchImpl?: typeof fetch; homeDir?: string; env?: NodeJS.ProcessEnv; machine?: MachineAddresses } = {},
): Promise<string | undefined> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const homeDir = opts.homeDir ?? homedir()
  const env = opts.env ?? process.env

  const machine = opts.machine ?? realMachine()
  const fromRegistry = await readRegistryToken(daemonUrl, registryDir(homeDir, env), machine)
  if (fromRegistry) return fromRegistry
  return readWorkspaceToken(daemonUrl, fetchImpl, machine)
}

/** `$AGENTPROTO_HOME/daemons` when set, else `<home>/.agentproto/daemons`: the directory the daemon writes to. */
function registryDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const own = env["AGENTPROTO_HOME"]
  return join(own !== undefined && own.trim() !== "" ? resolve(own) : join(homeDir, ".agentproto"), "daemons")
}

/** The addresses and the name of this machine. Injected by tests. */
export interface MachineAddresses {
  addresses: readonly string[]
  hostname: string
}

function realMachine(): MachineAddresses {
  const addresses: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) addresses.push(i.address)
  return { addresses, hostname: hostname() }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"])
const WILDCARD = new Set(["0.0.0.0", "::", ""])
const bare = (h: string): string => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "")

/**
 * The host is this machine's, as far as a daemon bound to `bind` (read as 127.0.0.1 when the entry records none) can be reached there:
 * - a loopback bind is reached by a loopback host only;
 * - a bind to every interface (`0.0.0.0`, `::`) is reached by a loopback host, by the wildcard host itself (the URL of a discovered daemon is built
 *   from its bind), by an address of this machine and by its name (with or without `.local`);
 * - any other bind is reached by that address only, never by loopback.
 */
export function isLocalAddress(rawHost: string, bind: unknown, machine: MachineAddresses): boolean {
  const host = bare(rawHost)
  if (host === "") return false
  const b = typeof bind === "string" ? bare(bind) : "127.0.0.1"
  if (WILDCARD.has(b)) {
    if (LOOPBACK.has(host) || (host !== "" && WILDCARD.has(host))) return true
    if (machine.addresses.some(a => bare(a) === host)) return true
    const name = machine.hostname.toLowerCase().replace(/\.local$/, "")
    return host === name || host === `${name}.local`
  }
  if (LOOPBACK.has(b)) return LOOPBACK.has(host)
  return host === b
}

/** The entry describes the daemon at this URL: same port, a local address, a live pid. */
function describesDaemon(meta: RegistryMetaLike, url: URL, machine: MachineAddresses): boolean {
  if (typeof meta.port === "number" && String(meta.port) !== url.port) return false
  if (!isLocalAddress(url.hostname, meta.bind, machine)) return false
  if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) return false
  return true
}

async function readRegistryToken(daemonUrl: string, dir: string, machine: MachineAddresses): Promise<string | undefined> {
  let url: URL
  try {
    url = new URL(daemonUrl)
  } catch {
    return undefined
  }
  if (!url.port) return undefined
  try {
    const raw = await readFile(join(dir, `${url.port}.json`), "utf8")
    const meta = JSON.parse(raw) as RegistryMetaLike
    if (!describesDaemon(meta, url, machine)) return undefined
    return typeof meta.token === "string" && meta.token ? meta.token : undefined
  } catch {
    return undefined
  }
}

async function readWorkspaceToken(
  daemonUrl: string,
  fetchImpl: typeof fetch,
  machine: MachineAddresses,
): Promise<string | undefined> {
  try {
    const url = new URL(daemonUrl)
    // Before anything is asked of the server: it names the file to read, so it must be this machine's.
    if (!isLocalAddress(url.hostname, "0.0.0.0", machine)) return undefined
    const res = await fetchImpl(`${daemonUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    if (!res.ok) return undefined
    const health = (await res.json()) as { workspace?: unknown }
    if (typeof health.workspace !== "string" || !health.workspace) return undefined
    const raw = await readFile(join(health.workspace, ".agentproto", "runtime.json"), "utf8")
    const meta = JSON.parse(raw) as RegistryMetaLike
    // This file is keyed by workspace, not port: another daemon on the same root may have written it. It must name this daemon's port.
    if (typeof meta.port !== "number" || String(meta.port) !== url.port) return undefined
    if (!isLocalAddress(url.hostname, meta.bind, machine)) return undefined
    if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) return undefined
    return typeof meta.token === "string" && meta.token ? meta.token : undefined
  } catch {
    return undefined
  }
}

/**
 * POST /sessions/:id/prompt?wait=false — the REST equivalent of the
 * `agent_prompt` MCP tool. Fire-and-forget on purpose: an external
 * webhook sender may have a short timeout, and there's no reason to
 * hold its connection open for an entire LLM turn just to relay one
 * message in.
 */
export async function sendAgentPrompt(
  daemonUrl: string,
  sessionId: string,
  text: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<DeliveryResult> {
  try {
    const res = await fetchImpl(
      `${daemonUrl}/sessions/${encodeURIComponent(sessionId)}/prompt?wait=false`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ prompt: text }),
        signal: AbortSignal.timeout(15_000),
      },
    )
    if (res.ok) return { ok: true, status: res.status }
    return { ok: false, status: res.status, message: await describeErrorResponse(res) }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

async function describeErrorResponse(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown }
    if (typeof body.message === "string") return body.message
    if (typeof body.error === "string") return body.error
    return JSON.stringify(body)
  } catch {
    return `HTTP ${res.status}`
  }
}

/**
 * Writes text to a live PTY session's stdin. Unlike `agent_prompt`,
 * there is no plain-HTTP REST route for `terminal_input` on the
 * daemon — the only transport is the WebSocket upgrade at
 * /sessions/:id/pty (JSON frames), so this is the one delivery path
 * that isn't a simple fetch() call.
 */
export async function sendTerminalInput(
  daemonUrl: string,
  sessionId: string,
  text: string,
  token: string | undefined,
  timeoutMs = 10_000,
): Promise<DeliveryResult> {
  // A short attach that only writes input: it never answers the child's
  // terminal queries (`answers=0`, see the daemon's attachPty).
  const wsUrl = `${daemonUrl.replace(/^http/, "ws")}/sessions/${encodeURIComponent(sessionId)}/pty?answers=0`
  return new Promise<DeliveryResult>(resolvePromise => {
    let settled = false
    const settle = (result: DeliveryResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }

    const ws = new WebSocket(wsUrl, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })
    const timer = setTimeout(() => {
      ws.terminate()
      settle({ ok: false, message: "terminal_input: timed out connecting to the daemon" })
    }, timeoutMs)

    ws.once("open", () => {
      ws.send(JSON.stringify({ kind: "input", text }))
      ws.close(1000)
      settle({ ok: true })
    })
    ws.once("unexpected-response", (_req, res) => {
      ws.terminate()
      settle({
        ok: false,
        status: res.statusCode,
        message: `terminal_input: daemon rejected the WebSocket upgrade with HTTP ${res.statusCode}`,
      })
    })
    ws.on("error", err => {
      settle({ ok: false, message: err instanceof Error ? err.message : String(err) })
    })
  })
}

interface TunnelDescriptorLike {
  publicUrl?: unknown
  status?: unknown
}

/**
 * POST /tunnels — ask the daemon for a public tunnel to `port`. A mutating
 * route, so it carries the daemon's per-boot token (resolved like the
 * prompt delivery does) and a JSON content-type.
 */
export async function createPublicTunnel(
  daemonUrl: string,
  port: number,
  opts: { fetchImpl?: typeof fetch; token?: string } = {},
): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const token = opts.token ?? (await resolveDaemonToken(daemonUrl, { fetchImpl }))
  const res = await fetchImpl(`${daemonUrl}/tunnels`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ targetPort: port, label: "agentproto-relay" }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(`failed to create tunnel: HTTP ${res.status} ${text}`)
  }
  const desc = (await res.json()) as TunnelDescriptorLike
  if (typeof desc.publicUrl !== "string" || !desc.publicUrl) {
    throw new Error(`daemon did not return a publicUrl: ${JSON.stringify(desc)}`)
  }
  return desc.publicUrl
}
