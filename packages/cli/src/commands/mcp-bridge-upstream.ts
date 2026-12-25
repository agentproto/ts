/**
 * The daemon side of `agentproto mcp-bridge`: one MCP client to the daemon's
 * HTTP `/mcp`, connected in the background with retry and backoff.
 *
 * The bridge answers the host's stdio `initialize` before this connection
 * exists. A stdio host (Claude Code, Codex, Cursor) gives up on a server that
 * does not answer `initialize` within about 30 s, and a loaded daemon can take
 * longer than that to answer its own `initialize`. Requests that need the
 * daemon wait for it here, up to `readyMs`, then fail with a clear MCP error
 * instead of the bridge exiting. A daemon restart is recovered without
 * restarting the host: the loop reconnects when the transport closes or errors.
 */

import { loopbackOperatorHeaders } from "./_daemon-helpers.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { ErrorCode, McpError, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js"

/** How long a request waits for the daemon before failing. */
export const READY_TIMEOUT_MS = 120_000
/** Reconnect backoff bounds: a daemon restart should recover unaided. */
export const RECONNECT_BASE_MS = 500
export const RECONNECT_MAX_MS = 10_000

export const NOT_READY_ERROR = "the agentproto daemon is not connected yet"

/** `AGENTPROTO_MCP_READY_TIMEOUT_MS`, else {@link READY_TIMEOUT_MS}. */
export function readyTimeoutMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.AGENTPROTO_MCP_READY_TIMEOUT_MS
  if (!raw) return READY_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : READY_TIMEOUT_MS
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class DaemonUpstream {
  /** Called with the tool list read at each (re)connection. */
  onTools: ((list: ListToolsResult) => void) | undefined
  private client: Client | undefined
  private parkResolver: (() => void) | undefined
  private readonly waiters = new Set<() => void>()
  private stopped = false

  constructor(
    /** The daemon MCP URL this bridge dials. */
    readonly url: string,
    private readonly logUrl: string,
    readonly headers: Readonly<Record<string, string>>,
    private readonly readyMs: number,
    private readonly log: (line: string) => void,
    /** `--ensure-daemon`: called once from `start()`; the retry loop carries on regardless. */
    private readonly ensure?: () => Promise<unknown>,
  ) {}

  /** Start the background connect/retry loop. Returns at once. */
  start(): void {
    if (this.ensure) void this.ensure().catch(() => {})
    void this.loop()
  }

  /**
   * One connect attempt, outside the retry loop, then close: true when the
   * daemon answered `initialize` and `tools/list`. Logs the failure with the
   * same hint as the loop.
   */
  async probeOnce(): Promise<boolean> {
    try {
      const toolCount = await this.connectOnce()
      this.log(`agentproto mcp-bridge: connected to ${this.logUrl}, ${toolCount} tool(s)`)
      return true
    } catch (err) {
      this.log(
        `agentproto mcp-bridge: failed to connect to daemon at ${this.logUrl}, ${errText(err)}. ` +
          "Is the daemon running? Start it: agentproto serve",
      )
      return false
    } finally {
      await this.close()
    }
  }

  /** Stop reconnecting and close the current connection. */
  async close(): Promise<void> {
    this.stopped = true
    const client = this.client
    this.teardown()
    await client?.close().catch(() => {})
  }

  /**
   * Run `fn` against the connected daemon client, waiting up to `readyMs` for
   * the connection. Throws an MCP error naming the daemon URL when it does
   * not come up in time.
   */
  async withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.readyMs
    while (!this.client) {
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new McpError(
          ErrorCode.InternalError,
          `${NOT_READY_ERROR} (waited ${this.readyMs}ms for ${this.logUrl}). ` +
            "Is the daemon running? Start it: agentproto serve",
        )
      }
      await this.waitForChange(left)
    }
    return fn(this.client)
  }

  private async loop(): Promise<void> {
    let backoff = RECONNECT_BASE_MS
    while (!this.stopped) {
      try {
        const toolCount = await this.connectOnce()
        backoff = RECONNECT_BASE_MS
        this.log(
          `agentproto mcp-bridge: connected to ${this.logUrl}, proxying ${toolCount} tool(s) over stdio`,
        )
        await this.park()
        if (this.stopped) return
        this.log(`agentproto mcp-bridge: daemon connection to ${this.logUrl} closed, reconnecting`)
      } catch (err) {
        if (this.stopped) return
        this.log(
          `agentproto mcp-bridge: daemon at ${this.logUrl} not ready, ${errText(err)}; ` +
            `retrying in ${backoff}ms (Is the daemon running? Start it: agentproto serve)`,
        )
      }
      this.teardown()
      await sleep(backoff)
      backoff = Math.min(backoff * 2, RECONNECT_MAX_MS)
    }
  }

  /** One attempt: `initialize`, then a first `tools/list` (its count is logged). */
  private async connectOnce(): Promise<number> {
    const client = new Client({ name: "agentproto-mcp-bridge", version: "0.1.0" }, { capabilities: {} })
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: this.headers },
      // A proof bound to each request, computed from the credential file at the
      // moment of the call; the bridge never holds the secret, and only the
      // daemon on this machine gets a proof.
      fetch: (input, init) => {
        const body = init?.body
        if (typeof input === "string" || input instanceof URL) {
          const extra = loopbackOperatorHeaders(String(input), init?.method ?? "GET", body === null ? undefined : (body as string | Uint8Array | undefined), init?.headers)
          if (Object.keys(extra).length > 0) {
            const headers = new Headers(init?.headers)
            for (const [k, v] of Object.entries(extra)) headers.set(k, v)
            return fetch(input, { ...init, headers })
          }
        }
        return fetch(input, init)
      },
    })
    // A late close or error of an old transport must not tear down a newer
    // connection: only act while this client is current (or none is).
    const down = (): void => {
      if (this.client === undefined || this.client === client) this.teardown()
    }
    transport.onclose = down
    transport.onerror = err => {
      this.log(`agentproto mcp-bridge: daemon transport error, ${errText(err)}`)
      down()
    }
    try {
      await client.connect(transport)
      const list = await client.listTools()
      this.client = client
      this.poke()
      this.onTools?.(list)
      return list.tools.length
    } catch (err) {
      void client.close().catch(() => {})
      throw err
    }
  }

  /** Resolved by `teardown()`: what the loop waits on while connected. */
  private park(): Promise<void> {
    return new Promise<void>(resolve => {
      this.parkResolver = resolve
    })
  }

  private teardown(): void {
    const client = this.client
    const resolve = this.parkResolver
    this.client = undefined
    this.parkResolver = undefined
    resolve?.()
    this.poke()
    void client?.close().catch(() => {})
  }

  private poke(): void {
    const waiters = [...this.waiters]
    this.waiters.clear()
    for (const wake of waiters) wake()
  }

  /** Resolve on a connection change, or after `ms`, whichever comes first. */
  private waitForChange(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }
}
