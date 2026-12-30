/**
 * Adapter from a WebSocket-shaped object to a `FrameSink`. Works with
 * both the browser-native WebSocket API and the `ws` library's server
 * sockets — anything with `send`, `close`, and `addEventListener`-style
 * `message`/`close` events.
 *
 * Why a duck-typed shape and not `import("ws")`: the cli, the host,
 * and (eventually) browser hosts all need to wrap WS instances they
 * obtained themselves. Importing `ws` in this package would force
 * every consumer to install it even when running in environments
 * (Bun, Deno, browser) that ship native WebSocket.
 */

import { utf8Decode, utf8Encode } from "./bytes.js"
import { encodeFrame, parseFrame, type TunnelFrame } from "./frames.js"
import type { FrameSink } from "./transport.js"

export interface WebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  readyState: number
  addEventListener(
    event: "message",
    handler: (ev: { data: string | ArrayBuffer | Uint8Array }) => void
  ): void
  addEventListener(event: "close", handler: (ev: { code?: number; reason?: string }) => void): void
  addEventListener(event: "error", handler: (ev: { message?: string }) => void): void
}

const READY_OPEN = 1

/** Same small bounds as the relay's parked-socket queue: a real sealed hello
 *  is one frame under 1 KiB (a few KiB with the maximum close reports). This
 *  adapter is shared, so past either cap it discards as it did before instead
 *  of closing a caller whose peer legitimately sent more. */
const MAX_EARLY_FRAMES = 2
const MAX_EARLY_BYTES = 8 * 1024

export function wrapWebSocket(ws: WebSocketLike): FrameSink {
  const frameHandlers = new Set<(frame: TunnelFrame) => void>()
  const closeHandlers = new Set<(reason?: string) => void>()
  /** Frames that arrived before anyone subscribed (a peer can talk the
   *  instant the socket opens, before the caller finishes its setup). Replayed
   *  in a microtask, in order, to the first `onFrame` subscriber only. */
  const early: TunnelFrame[] = []
  let earlyBytes = 0
  let earlyOverflowed = false
  let everSubscribed = false
  /** A replay microtask is pending: live frames wait behind the held ones. */
  let replaying = false
  const deferredLive: TunnelFrame[] = []
  let closePending = false
  let isOpen = ws.readyState === READY_OPEN
  /** Why WE closed the socket, when we did: the close event itself only
   *  carries the code/reason the peer echoed back. */
  let localReason: string | undefined
  /** A close/error that happened before any `onClose` subscriber, kept so the
   *  first one still sees it. */
  let finalCloseReason: string | undefined

  const notifyCloseNow = (reason: string): void => {
    const handlers = [...closeHandlers]
    frameHandlers.clear()
    closeHandlers.clear()
    for (const h of handlers) h(reason)
  }

  const markClosed = (reason: string): void => {
    if (!isOpen) return
    isOpen = false
    finalCloseReason = reason
    if (replaying) {
      // Held frames, then live ones, then the close.
      closePending = true
      return
    }
    notifyCloseNow(reason)
  }

  // The `ws` library delivers Buffer (a Uint8Array); the browser delivers
  // string or ArrayBuffer. We coerce to string and parse — everything we send
  // is JSON text, so non-text payloads are protocol violations and get
  // dropped.
  const onMessage = (ev: { data: string | ArrayBuffer | Uint8Array }): void => {
    let text: string
    if (typeof ev.data === "string") text = ev.data
    else if (ev.data instanceof ArrayBuffer) text = utf8Decode(new Uint8Array(ev.data))
    else text = utf8Decode(ev.data)
    const frame = parseFrame(text)
    if (!frame) return
    if (!everSubscribed) {
      if (earlyOverflowed) return
      const nextBytes = earlyBytes + utf8Encode(text).length
      if (early.length + 1 > MAX_EARLY_FRAMES || nextBytes > MAX_EARLY_BYTES) {
        early.length = 0
        earlyBytes = 0
        earlyOverflowed = true
        return
      }
      early.push(frame)
      earlyBytes = nextBytes
      return
    }
    if (replaying) {
      deferredLive.push(frame)
      return
    }
    if (frameHandlers.size === 0) return
    for (const h of [...frameHandlers]) if (frameHandlers.has(h)) h(frame)
  }

  const onClose = (ev?: { code?: number; reason?: string }): void => {
    if (!isOpen) return
    // A close we asked for keeps our reason (a keepalive timeout, a decrypt
    // failure…); a remote or network close reports the WebSocket code and
    // reason, which is all that tells a hang-up from a dropped connection.
    let reason = localReason !== undefined ? `local: ${localReason}` : "transport.closed"
    if (localReason === undefined) {
      const detail = [
        typeof ev?.code === "number" ? `code=${ev.code}` : "",
        ev?.reason ? `reason=${JSON.stringify(ev.reason.slice(0, 120))}` : "",
      ].filter(Boolean)
      if (detail.length) reason += ` (${detail.join(" ")})`
    }
    markClosed(reason)
  }

  const onError = (ev: { message?: string }): void => {
    markClosed(ev.message ?? "transport.error")
  }

  ws.addEventListener("message", onMessage)
  ws.addEventListener("close", onClose)
  ws.addEventListener("error", onError)

  return {
    get isOpen() {
      return isOpen
    },
    send(frame) {
      if (!isOpen) return
      try {
        ws.send(encodeFrame(frame))
      } catch {
        // Send-on-closed-socket is a benign race; rely on the close
        // handler to flip isOpen and let listeners drain naturally.
      }
    },
    close(reason) {
      if (!isOpen) return
      localReason ??= reason ?? "closed"
      try {
        ws.close(1000, reason)
      } catch {
        // ignore
      }
    },
    onFrame(handler) {
      frameHandlers.add(handler)
      if (!everSubscribed) {
        everSubscribed = true
        if (early.length > 0) {
          const queued = early.splice(0)
          earlyBytes = 0
          replaying = true
          queueMicrotask(() => {
            // Held frames go to the first subscriber only, and it gets
            // nothing more once it unsubscribes.
            while (queued.length > 0 && frameHandlers.has(handler)) {
              handler(queued.shift()!)
            }
            queued.length = 0
            // Live frames that arrived during the replay follow in order;
            // a re-entrant send lands at the tail and cannot overtake.
            while (deferredLive.length > 0) {
              const frame = deferredLive.shift()!
              for (const h of [...frameHandlers]) if (frameHandlers.has(h)) h(frame)
            }
            replaying = false
            if (closePending) {
              closePending = false
              if (finalCloseReason !== undefined) notifyCloseNow(finalCloseReason)
            }
          })
        }
      }
      return () => frameHandlers.delete(handler)
    },
    onClose(handler) {
      if (finalCloseReason === undefined) {
        closeHandlers.add(handler)
        return () => closeHandlers.delete(handler)
      }
      if (replaying) {
        closeHandlers.add(handler)
        closePending = true
        return () => closeHandlers.delete(handler)
      }
      // Registration never calls the handler synchronously: the close is
      // delivered in a microtask, and cancels if unsubscribed before it runs.
      let active = true
      let wrapped: ((reason?: string) => void) | null = null
      queueMicrotask(() => {
        if (!active) return
        const reason = finalCloseReason
        if (reason === undefined) return
        if (replaying) {
          wrapped = (r?: string) => {
            if (active) handler(r)
          }
          closeHandlers.add(wrapped)
          closePending = true
          return
        }
        handler(reason)
      })
      return () => {
        active = false
        if (wrapped) closeHandlers.delete(wrapped)
      }
    },
  }
}
