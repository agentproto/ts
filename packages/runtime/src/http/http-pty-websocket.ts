/**
 * `WS /sessions/:id/pty` bridge for the HTTP server: upgrade rejection,
 * the per-connection PTY WebSocket handler and its backpressure rules.
 * Moved verbatim out of `http-server.ts`, which re-exports the public names.
 */
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import type { WebSocket } from "ws"
import { applyBracketedPasteWrap } from "../sessions/terminal-output.js"
import type { SessionsRegistry } from "../sessions/types.js"

/**
 * Reject an HTTP upgrade attempt with a structured plaintext body.
 * `ws.handleUpgrade` is meant to be the success path — if we can't
 * accept the upgrade we write a minimal HTTP response and destroy
 * the socket, matching ws's own internal error path.
 */
export function rejectUpgrade(
  socket: Duplex,
  status: number,
  reason: string,
  message?: string,
  /** Extra fields of the JSON body (e.g. the act of an `operator_proof_required` refusal). */
  extra?: Record<string, string>,
): void {
  const reasonText = `${status} ${reason}`
  const body: { error: string; message?: string; [k: string]: string | undefined } = { error: reason, ...extra }
  if (message) body.message = message
  try {
    socket.write(
      `HTTP/1.1 ${reasonText}\r\n` +
        `Content-Type: application/json\r\n` +
        `Connection: close\r\n\r\n` +
        JSON.stringify(body) +
        `\n`,
    )
  } catch {
    // socket already gone — fall through
  }
  socket.destroy()
}

/** Above this many queued bytes, a PTY WS subscriber starts losing data
 *  frames (see {@link shouldDropPtyFrame}). */
export const PTY_WS_BACKPRESSURE_BYTES = 256 * 1024

/**
 * Whether a PTY data frame is dropped for a slow WS client. A slow client
 * must not stall the fan-out to the others, so its frames are dropped once
 * more than {@link PTY_WS_BACKPRESSURE_BYTES} are queued; except a frame
 * carrying terminal queries this client is the one expected to answer: the
 * child waits for that reply and nobody else would give it.
 */
export function shouldDropPtyFrame(bufferedAmount: number, carriesQueries: boolean): boolean {
  return bufferedAmount > PTY_WS_BACKPRESSURE_BYTES && !carriesQueries
}

/** `answers` query parameter of `WS /sessions/:id/pty`: only the literal
 *  `0` marks a client that never answers terminal queries; absent or any
 *  other value means it does (see attachPty's `answersQueries`). */
export function ptyClientAnswersQueries(answersParam: string | null): boolean {
  return answersParam !== "0"
}

/**
 * Per-connection WS handler for /sessions/:id/pty. Attaches as a
 * subscriber to the SessionsRegistry; bridges JSON frames in both
 * directions. Per-subscriber backpressure: if the WS's `bufferedAmount`
 * exceeds a threshold, the next chunk is dropped (slow client must
 * not stall the daemon's fan-out to other subscribers).
 */
export function handlePtyWebSocket(
  ws: WebSocket,
  req: IncomingMessage,
  sessionId: string,
  registry: SessionsRegistry,
): void {
  // Parse cols/rows from the query string for the initial dimension
  // hint. Real clients will send a {kind:"resize"} immediately after
  // connecting; this seeds the registry's min-size calculation so the
  // first replay frames render at a sensible width if no resize comes.
  const query = new URLSearchParams(
    (req.url ?? "").includes("?") ? (req.url ?? "").split("?")[1] : "",
  )
  const cols = clampPositiveInt(query.get("cols"), 80)
  const rows = clampPositiveInt(query.get("rows"), 24)
  const answersQueries = ptyClientAnswersQueries(query.get("answers"))

  const handle = registry.attachPty(
    sessionId,
    { cols, rows },
    (chunk, info) => {
      if (ws.readyState !== ws.OPEN) return
      // Drop under backpressure, never a chunk with queries to answer.
      if (shouldDropPtyFrame(ws.bufferedAmount, info?.carriesQueries === true)) return
      ws.send(
        JSON.stringify({ kind: "data", b64: chunk.toString("base64") }),
      )
    },
    evt => {
      if (ws.readyState !== ws.OPEN) return
      ws.send(
        JSON.stringify({
          kind: "exit",
          exitCode: evt.exitCode,
          ...(evt.signal != null ? { signal: evt.signal } : {}),
        }),
      )
      // Close ourselves once we've emitted exit — the session can be
      // reattached for a buffer replay but this socket is done.
      try {
        ws.close(1000, "session exited")
      } catch {
        // ignore
      }
    },
    { answersQueries },
  )

  if (!handle) {
    // Race: the session may have vanished between the upgrade and
    // attach. Close politely.
    try {
      ws.close(1011, "session not attachable")
    } catch {
      // ignore
    }
    return
  }

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      // Binary frames not supported yet — wire format is JSON-only.
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(raw.toString("utf8"))
    } catch {
      return // malformed
    }
    if (!frame || typeof frame !== "object") return
    const f = frame as Record<string, unknown>
    switch (f.kind) {
      case "input": {
        // Accept either {text} (UTF-8) or {b64} (arbitrary bytes,
        // useful for clients sending raw key sequences). Same
        // bracketed-paste wrap as terminal_input/POST .../terminal/input
        // — see applyBracketedPasteWrap's doc in sessions.ts. `b64`
        // frames are typically control-key sequences, not pasted text,
        // so only `text` is wrap-checked here (matching the other two
        // call sites' `text`-only wrap scope).
        if (typeof f.text === "string") {
          handle.write(applyBracketedPasteWrap(registry, sessionId, f.text))
        } else if (typeof f.b64 === "string") {
          try {
            handle.write(Buffer.from(f.b64, "base64").toString("utf8"))
          } catch {
            // ignore malformed base64
          }
        }
        break
      }
      case "resize": {
        const c =
          typeof f.cols === "number" && f.cols > 0 ? Math.floor(f.cols) : null
        const r =
          typeof f.rows === "number" && f.rows > 0 ? Math.floor(f.rows) : null
        if (c && r) handle.resize(c, r)
        break
      }
      case "ping":
        // Reply with pong so client keepalive logic works. Optional.
        try {
          ws.send(JSON.stringify({ kind: "pong" }))
        } catch {
          // ignore
        }
        break
      // Unknown kinds silently dropped; reserved for forward compat.
    }
  })

  ws.on("close", () => {
    handle.detach()
  })
  ws.on("error", () => {
    handle.detach()
  })
}

export function clampPositiveInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
