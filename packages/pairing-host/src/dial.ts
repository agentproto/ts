import type { Agent } from "node:http"
import WebSocket from "ws"
import { wrapWebSocket, type FrameSink } from "@agentproto/acp/tunnel"

export interface DialRendezvousOptions {
  /** A `ws`-compatible agent (e.g. an HTTPS proxy agent). `ws` ignores
   *  `HTTPS_PROXY` on its own, so a host behind a proxy passes one here. */
  agent?: Agent
  /** Ping interval of the parked socket (default 25 s); a socket still
   *  unanswered after two further pings (about three intervals) is terminated
   *  so its loop re-dials. */
  keepaliveMs?: number
  /** How long to wait for the WebSocket upgrade handshake (default 15 s).
   *  A timeout rejects with `RendezvousDialTimeoutError`, distinct from a
   *  network/refusal error so the registry can log it as its own failure. */
  handshakeTimeoutMs?: number
}

const KEEPALIVE_MS = 25_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const WS_HANDSHAKE_TIMEOUT_MESSAGE = "Opening handshake has timed out"

/** The upgrade to the rendezvous broker did not complete in time. */
export class RendezvousDialTimeoutError extends Error {
  readonly code = "ETIMEDOUT"
  constructor(timeoutMs: number, options?: { cause?: unknown }) {
    super(`rendezvous dial timed out after ${timeoutMs}ms (websocket handshake did not complete)`, options)
    this.name = "RendezvousDialTimeoutError"
  }
}

/**
 * A standing connection sits idle for minutes, and a socket the network or the
 * broker silently dropped looks open forever without traffic: the loop would
 * park on it and no client could ever reach the daemon. Ping it; terminate on
 * missing pongs so the registry's loop re-dials a fresh one.
 */
function startKeepalive(ws: WebSocket, everyMs: number): void {
  let missed = 0
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return
    if (missed >= 2) {
      ws.terminate()
      return
    }
    missed++
    try {
      ws.ping()
    } catch {
      ws.terminate()
    }
  }, everyMs)
  timer.unref?.()
  ws.on("pong", () => {
    missed = 0
  })
  ws.once("close", () => clearInterval(timer))
}

/**
 * Dial a rendezvous broker outbound and adapt the socket to a `FrameSink`.
 * The default `PairingRegistryDeps.dial`. Rejects if the dial fails; honours
 * `signal` so a registry shutdown tears down an in-flight dial promptly.
 */
export async function dialRendezvous(
  url: string,
  signal: AbortSignal,
  opts: DialRendezvousOptions = {},
): Promise<FrameSink> {
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const ws = new WebSocket(url, {
    ...(opts.agent ? { agent: opts.agent } : {}),
    handshakeTimeout: handshakeTimeoutMs,
  })
  // Aborting a CONNECTING socket makes `ws` emit an async 'error' after the dial
  // listeners are gone; with no listener that crashes the process. The dial
  // outcome is reported through the promise, so this one is intentionally inert.
  ws.on("error", () => {})
  const sink = await new Promise<FrameSink>((resolve, reject) => {
    const cleanup = (): void => {
      ws.off("open", onOpen)
      ws.off("error", onError)
      signal.removeEventListener("abort", onAbort)
    }
    const onOpen = (): void => {
      cleanup()
      // Adapt synchronously in the open handler: a frame that arrives in the
      // same tick (a buffered client hello flushed on splice) must not land
      // before the socket's message listener is attached.
      resolve(wrapWebSocket(ws))
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(
        err.message === WS_HANDSHAKE_TIMEOUT_MESSAGE
          ? new RendezvousDialTimeoutError(handshakeTimeoutMs, { cause: err })
          : err,
      )
    }
    const onAbort = (): void => {
      cleanup()
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
      reject(new Error("dial aborted"))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    ws.once("open", onOpen)
    ws.once("error", onError)
    signal.addEventListener("abort", onAbort)
  })
  startKeepalive(ws, opts.keepaliveMs ?? KEEPALIVE_MS)
  return sink
}
