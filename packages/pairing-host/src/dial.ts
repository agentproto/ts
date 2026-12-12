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
}

const KEEPALIVE_MS = 25_000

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
  const ws = new WebSocket(url, opts.agent ? { agent: opts.agent } : undefined)
  // Aborting a CONNECTING socket makes `ws` emit an async 'error' after the dial
  // listeners are gone; with no listener that crashes the process. The dial
  // outcome is reported through the promise, so this one is intentionally inert.
  ws.on("error", () => {})
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      ws.off("open", onOpen)
      ws.off("error", onError)
      signal.removeEventListener("abort", onAbort)
    }
    const onOpen = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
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
  return wrapWebSocket(ws as unknown as Parameters<typeof wrapWebSocket>[0])
}
