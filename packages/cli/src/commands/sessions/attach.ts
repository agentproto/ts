/**
 * `agentproto sessions mirror` and the interactive attach (`--attach`,
 * Enter in the dashboard): line-based SSE for ACP sessions, a WebSocket PTY
 * bridge for terminal sessions. Moved verbatim out of `../sessions.ts`.
 */
import { parseArgs } from "node:util"
import http from "node:http"
import https from "node:https"
import WebSocket from "ws"
import type { SessionDescriptor } from "@agentproto/runtime"
import {
  discoverDaemon,
  printNoDaemonError,
  httpGetJson,
  humaniseDelta,
  type DaemonEndpoint,
  describeDaemonError,
} from "../_daemon-helpers.js"
import { attachMode, type AttachOpts } from "../sessions.js"

export async function runMirror(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { "no-color": { type: "boolean" } },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions mirror: missing session id or name.\n" +
        "  Try: agentproto sessions mirror claude-tui\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions mirror")
    return 2
  }
  const endpoint = report.found
  let desc: SessionDescriptor
  try {
    desc = await httpGetJson<SessionDescriptor>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions mirror: no session "${id}".\n`,
      )
      return 2
    }
    process.stderr.write(`agentproto sessions mirror: ${describeDaemonError(msg)}\n`)
    return 1
  }
  // Pre-attach status check — the underlying PTY process is gone for
  // exited/killed/error sessions; the WS upgrade would only return a
  // confusing close 1011 mid-stream. Tell the user what happened and
  // point at restart.
  if (
    desc.pty === true &&
    (desc.status === "exited" ||
      desc.status === "killed" ||
      desc.status === "error")
  ) {
    printDeadSessionHint("agentproto sessions mirror", desc)
    return 2
  }
  if (desc.pty === true) {
    return runPtyMirror(endpoint, desc)
  }
  // SSE stream is already read-only — same shape as --attach for
  // non-PTY sessions. Reuse it directly so `mirror` is symmetric.
  return runSseAttach(endpoint, desc, !values["no-color"])
}

/**
 * Read-only WS attach to a PTY session. Bytes flow ONLY from daemon
 * → stdout. stdin stays in the user's normal shell state — Ctrl-C
 * triggers SIGINT to this Node process, which exits cleanly without
 * touching the underlying PTY (the daemon-side handle.detach() runs
 * on WS close, leaving the session alive for other attachers).
 */
async function runPtyMirror(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
): Promise<number> {
  return new Promise(done => {
    const initialCols = process.stdout.columns ?? 80
    const initialRows = process.stdout.rows ?? 24
    // Read-only: stdin is never forwarded, so this client cannot answer
    // the child's terminal queries (`answers=0`, see attachPty).
    const wsUrl = `${endpoint.url.replace(/^http/, "ws")}/sessions/${desc.id}/pty?cols=${initialCols}&rows=${initialRows}&answers=0`
    const ws = new WebSocket(wsUrl, {
      headers: endpoint.token
        ? { authorization: `Bearer ${endpoint.token}` }
        : {},
    })

    process.stderr.write(
      `\x1b[2m─ mirroring ${desc.id}${desc.name ? ` (${desc.name})` : ""} · read-only · Ctrl-C to exit ·\x1b[0m\n`,
    )

    let closed = false
    const close = (code: number): void => {
      if (closed) return
      closed = true
      try {
        ws.close(1000, "client mirror end")
      } catch {
        // ignore
      }
      done(code)
    }

    ws.on("message", raw => {
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString("utf8"))
      } catch {
        return
      }
      if (!frame || typeof frame !== "object") return
      const f = frame as Record<string, unknown>
      if (f.kind === "data" && typeof f.b64 === "string") {
        try {
          process.stdout.write(Buffer.from(f.b64, "base64"))
        } catch {
          /* ignore */
        }
      } else if (f.kind === "exit") {
        const code = typeof f.exitCode === "number" ? f.exitCode : 0
        process.stderr.write(
          `\n\x1b[2m─ session ${desc.id} exited (code ${code}) ·\x1b[0m\n`,
        )
        close(code)
      }
    })
    ws.on("error", err => {
      process.stderr.write(`agentproto sessions mirror: ${err.message}\n`)
      close(1)
    })
    ws.on("close", () => close(0))
    process.on("SIGINT", () => {
      process.stderr.write(
        `\n\x1b[2m─ mirror ended · session still running on daemon ·\x1b[0m\n`,
      )
      close(0)
    })
  })
}

export async function runAttach(opts: AttachOpts): Promise<number> {
  // Fetch the descriptor first. The daemon's GET handler resolves
  // id-or-name (see findByIdOrName in sessions.ts), so a typo
  // surfaces as a clean 404 here rather than mid-stream silence.
  let desc: SessionDescriptor
  try {
    desc = await httpGetJson<SessionDescriptor>(
      `${opts.endpoint.url}/sessions/${encodeURIComponent(opts.idOrName)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions --attach: no session "${opts.idOrName}".\n`,
      )
      return 2
    }
    process.stderr.write(`agentproto sessions --attach: ${describeDaemonError(msg)}\n`)
    return 1
  }
  if (
    desc.status === "exited" ||
    desc.status === "killed" ||
    desc.status === "error"
  ) {
    printDeadSessionHint("agentproto sessions --attach", desc)
    return 2
  }
  if (attachMode(desc) === "pty") {
    return runPtyAttach(opts.endpoint, desc, opts.colour)
  }
  return runSseAttach(opts.endpoint, desc, opts.colour)
}

/**
 * Pretty error for attach attempts against a dead session. Surfaces
 * the status + age + the exact restart command. Saves the user from
 * the cryptic "close 1011 — session not attachable" they'd otherwise
 * see when the WS upgrade fails mid-flight.
 */
export function printDeadSessionHint(
  verb: string,
  desc: SessionDescriptor,
): void {
  const handle = desc.name ?? desc.id
  const exitInfo =
    typeof desc.exitCode === "number" ? ` exit ${desc.exitCode}` : ""
  const age = desc.endedAt
    ? humaniseDelta(Date.now() - new Date(desc.endedAt).getTime()) + " ago"
    : "previously"
  process.stderr.write(
    `${verb}: session ${desc.id}${desc.name ? ` (${desc.name})` : ""} ` +
      `is \x1b[31m${desc.status}\x1b[0m (${age}${exitInfo}).\n` +
      `  Spawn a fresh instance with the same shape:\n` +
      `    agentproto sessions restart ${handle}\n` +
      `  Or look at its descriptor only:\n` +
      `    agentproto sessions   # see all\n`,
  )
}

async function runSseAttach(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
  colour: boolean,
): Promise<number> {
  return new Promise(done => {
    const url = new URL(`${endpoint.url}/sessions/${desc.id}/stream`)
    const lib = url.protocol === "https:" ? https : http
    const headers: Record<string, string> = { accept: "text/event-stream" }
    if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`
    process.stderr.write(
      `\x1b[2m─ attached to ${desc.id}${desc.name ? ` (${desc.name})` : ""} · Ctrl-C to detach ·\x1b[0m\n`,
    )
    const req = lib.get(url, { headers }, res => {
      if (res.statusCode === 404) {
        process.stderr.write(
          `agentproto sessions --attach: no session "${desc.id}".\n`,
        )
        done(2)
        return
      }
      if (res.statusCode !== 200) {
        process.stderr.write(
          `agentproto sessions --attach: HTTP ${res.statusCode}\n`,
        )
        done(1)
        return
      }
      let buf = ""
      res.setEncoding("utf8")
      res.on("data", chunk => {
        buf += chunk
        let idx = buf.indexOf("\n\n")
        while (idx !== -1) {
          const event = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of event.split("\n")) {
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim()
              try {
                const json = JSON.parse(payload) as {
                  line?: string
                  stream?: "stdout" | "stderr"
                }
                if (typeof json.line !== "string") continue
                if (colour && json.stream === "stderr") {
                  process.stdout.write(`\x1b[31m${json.line}\x1b[0m\n`)
                } else {
                  process.stdout.write(json.line + "\n")
                }
              } catch {
                // Ignore ill-formed frames silently — daemon may have
                // sent a comment / heartbeat the parser doesn't model.
              }
            }
          }
          idx = buf.indexOf("\n\n")
        }
      })
      res.on("end", () => done(0))
    })
    req.on("error", err => {
      process.stderr.write(`agentproto sessions --attach: ${err.message}\n`)
      done(1)
    })
    process.on("SIGINT", () => {
      req.destroy()
      done(0)
    })
  })
}

/**
 * PTY attach via the daemon's `/sessions/:id/pty` WebSocket. Sets the
 * caller's stdin to raw mode so every keystroke flows to the child
 * verbatim (including Ctrl-C → SIGINT in the PTY). Detach chord:
 *   Ctrl-]  q   close the WS, restore terminal modes, exit code 0
 * Without the chord the session stays alive on the daemon when the
 * process exits / closes. Resize is bridged via SIGWINCH.
 */
async function runPtyAttach(
  endpoint: DaemonEndpoint,
  desc: SessionDescriptor,
  _colour: boolean,
): Promise<number> {
  return new Promise(done => {
    const stdoutTty = process.stdout.isTTY === true
    const stdinTty = process.stdin.isTTY === true
    const initialCols =
      stdoutTty && process.stdout.columns ? process.stdout.columns : 80
    const initialRows =
      stdoutTty && process.stdout.rows ? process.stdout.rows : 24
    // No `answers=0` here, unlike `sessions mirror`: the real terminal answers the child's queries through the forwarded stdin.
    const wsUrl = `${endpoint.url.replace(/^http/, "ws")}/sessions/${desc.id}/pty?cols=${initialCols}&rows=${initialRows}`

    // Reconnect policy. close 1006 ("abnormal closure" — the daemon
    // process vanished mid-WS) triggers up to 5 retries with
    // 1s/2s/4s/4s/4s backoff. close 1000 (clean), 4xxx (app-level),
    // and 410/etc on initial handshake all exit immediately. The user
    // gets "── reconnecting (n/5)…" while we try; on success the
    // daemon replays its ring buffer so they see what they missed.
    const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 4_000, 4_000]
    let attempt = 0
    // The active WebSocket — re-pointed on each reconnect so the
    // stdin handler (registered once below) always sends to the
    // current connection.
    let ws: WebSocket = new WebSocket(wsUrl, {
      headers: endpoint.token
        ? { authorization: `Bearer ${endpoint.token}` }
        : {},
    })

    let armed = false
    // Triple-Ctrl-C detach: AZERTY-friendly alternative to Ctrl-] q
    // that doesn't conflict with Claude's own "press Ctrl-C again to
    // exit" UX. Claude exits on the 2nd Ctrl-C → child gone → WS
    // closes naturally. For non-Claude TUIs (bash, vim, htop, …)
    // three Ctrl-Cs in 1s is a deliberate signal we use to detach
    // without taking the child down; the extras forwarded to the
    // child are no-ops in those shells.
    const TRIPLE_CTRLC_WINDOW_MS = 1_000
    const ctrlCTimestamps: number[] = []
    let exitCode = 0
    let restored = false
    const restore = (): void => {
      if (restored) return
      restored = true
      if (stdinTty) {
        try {
          process.stdin.setRawMode(false)
        } catch {
          // ignore
        }
        process.stdin.pause()
      }
      process.stdin.off("data", onStdin)
      process.stdout.off("resize", onResize)
      process.off("SIGWINCH", onResize)
    }

    const onStdin = (raw: Buffer | string): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      // stdin's encoding mode may have been left in "utf8" by a prior
      // helper (printPickerTable, runWatch, …). Coerce to Buffer at
      // the boundary so byte-comparisons in the detach-chord scan are
      // reliable AND multi-byte chars survive base64 round-trip
      // (sending each byte as its own frame would split a 2-byte é).
      const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw

      // Triple-Ctrl-C detach. Track the last few Ctrl-C timestamps;
      // when three of them fall inside TRIPLE_CTRLC_WINDOW_MS we
      // detach. Each individual Ctrl-C is ALSO forwarded to the
      // child so the user's normal interrupt UX is preserved —
      // Claude's "press Ctrl-C again to exit" still works (it
      // happens on the 2nd press; the 3rd never fires because the
      // child is already gone, no detach is triggered there).
      if (chunk.length === 1 && chunk[0] === 0x03) {
        const now = Date.now()
        ctrlCTimestamps.push(now)
        // Keep only timestamps inside the window.
        while (
          ctrlCTimestamps.length > 0 &&
          now - ctrlCTimestamps[0]! > TRIPLE_CTRLC_WINDOW_MS
        ) {
          ctrlCTimestamps.shift()
        }
        if (ctrlCTimestamps.length >= 3) {
          ctrlCTimestamps.length = 0
          try {
            ws.close(1000, "client detach (triple-ctrlc)")
          } catch {
            // ignore
          }
          return
        }
        // Fall through to forward this Ctrl-C to the child.
      }

      // Detach chord scan: Ctrl-] (0x1d) then q/Q. Either part of the
      // chord may straddle two stdin chunks, so we keep `armed` across
      // invocations.
      let scan = chunk
      if (armed) {
        // Previous chunk ended with 0x1d. If THIS chunk starts with
        // q/Q, detach; otherwise emit the held 0x1d and the new bytes.
        const first = scan[0]
        if (first === 0x71 || first === 0x51) {
          armed = false
          try {
            ws.close(1000, "client detach")
          } catch {
            // ignore
          }
          return
        }
        // Not the chord — flush the held 0x1d as a leading byte by
        // prepending it before further processing.
        scan = Buffer.concat([Buffer.from([0x1d]), scan])
        armed = false
      }

      // Look for an in-chunk 0x1d. If found at the LAST position, hold
      // it for the next stdin event (it might pair with q/Q). If found
      // mid-chunk, check the very next byte — q/Q → detach, else let
      // both through.
      const idx = scan.indexOf(0x1d)
      if (idx === -1) {
        ws.send(JSON.stringify({ kind: "input", b64: scan.toString("base64") }))
        return
      }
      if (idx === scan.length - 1) {
        // Trailing 0x1d — defer.
        armed = true
        const head = scan.subarray(0, idx)
        if (head.length > 0) {
          ws.send(JSON.stringify({ kind: "input", b64: head.toString("base64") }))
        }
        return
      }
      const next = scan[idx + 1]
      if (next === 0x71 || next === 0x51) {
        // Detach mid-chunk. Send the head (bytes before 0x1d), drop
        // both chord bytes, then close. Anything after the chord is
        // discarded — typing past the detach chord is a user error.
        const head = scan.subarray(0, idx)
        if (head.length > 0) {
          ws.send(JSON.stringify({ kind: "input", b64: head.toString("base64") }))
        }
        try {
          ws.close(1000, "client detach")
        } catch {
          // ignore
        }
        return
      }
      // 0x1d followed by something other than q/Q — emit the whole
      // chunk as-is (the 0x1d may legitimately be Ctrl-] -> some app
      // command, e.g. less's prefix). The remote pty figures it out.
      ws.send(JSON.stringify({ kind: "input", b64: scan.toString("base64") }))
    }

    const onResize = (): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      const cols =
        stdoutTty && process.stdout.columns ? process.stdout.columns : 80
      const rows = stdoutTty && process.stdout.rows ? process.stdout.rows : 24
      ws.send(JSON.stringify({ kind: "resize", cols, rows }))
    }

    let inputWired = false
    let sessionExited = false

    const wireWs = (sock: WebSocket): void => {
      sock.on("open", () => {
        if (attempt === 0) {
          process.stderr.write(
            `\x1b[2m─\x1b[0m attached to \x1b[1m${desc.id}${desc.name ? ` (${desc.name})` : ""}\x1b[0m · ` +
              `\x1b[7m triple Ctrl-C \x1b[0m or \x1b[7m Ctrl-] then q \x1b[0m to detach · ` +
              `Ctrl-C reaches the child (works with Claude's exit)\n`,
          )
        } else {
          process.stderr.write(
            `\x1b[32m─ reconnected to ${desc.id} (attempt ${attempt + 1})\x1b[0m\n`,
          )
        }
        attempt = 0
        if (!inputWired) {
          if (stdinTty) {
            try {
              process.stdin.setRawMode(true)
            } catch {
              // ignore
            }
            process.stdin.resume()
          }
          process.stdin.on("data", onStdin)
          process.stdout.on("resize", onResize)
          process.on("SIGWINCH", onResize)
          inputWired = true
        }
        onResize()
      })

      sock.on("message", raw => {
        let frame: unknown
        try {
          frame = JSON.parse(raw.toString("utf8"))
        } catch {
          return
        }
        if (!frame || typeof frame !== "object") return
        const f = frame as Record<string, unknown>
        switch (f.kind) {
          case "data": {
            if (typeof f.b64 === "string") {
              try {
                process.stdout.write(Buffer.from(f.b64, "base64"))
              } catch {
                // ignore
              }
            }
            break
          }
          case "exit": {
            const code = typeof f.exitCode === "number" ? f.exitCode : 0
            process.stderr.write(
              `\n\x1b[2m─ session ${desc.id} exited (code ${code}) ·\x1b[0m\n`,
            )
            exitCode = code
            sessionExited = true
            break
          }
          // pong / unknown — ignore
        }
      })

      sock.on("close", (code: number, reason: Buffer) => {
        // 1000 = clean: either we initiated (detach) or daemon shut
        // us down cleanly. Either way we're done.
        // 1006 = abnormal: daemon process vanished without a close
        // frame. Worth retrying — they may be coming back up.
        // 4xxx / 410 / 401 / etc. = app-level rejection (session
        // exited, auth, etc.) — surfaced before WS upgrade. Done.
        if (sessionExited || code === 1000) {
          restore()
          done(exitCode)
          return
        }
        if (code === 1006 && attempt < RECONNECT_DELAYS_MS.length) {
          const delay = RECONNECT_DELAYS_MS[attempt] ?? 4_000
          attempt++
          process.stderr.write(
            `\x1b[33m─ disconnected (close ${code}) · reconnecting in ${Math.round(delay / 1000)}s (${attempt}/${RECONNECT_DELAYS_MS.length})…\x1b[0m\n`,
          )
          setTimeout(() => {
            ws = new WebSocket(wsUrl, {
              headers: endpoint.token
                ? { authorization: `Bearer ${endpoint.token}` }
                : {},
            })
            wireWs(ws)
          }, delay)
          return
        }
        // Out of retries or unknown close — surface clearly.
        const reasonText = reason && reason.length > 0 ? ` — ${reason.toString("utf8")}` : ""
        process.stderr.write(
          `\n\x1b[31m─ disconnected (close ${code}${reasonText})\x1b[0m\n` +
            `  daemon may be down. Restart it (\`agentproto serve\`) then re-attach:\n` +
            `    agentproto sessions --attach ${desc.name ?? desc.id}\n`,
        )
        restore()
        done(1)
      })

      sock.on("error", () => {
        // Don't write a noisy error line — 'close' will fire next
        // with the actual reason. WS errors during reconnect attempts
        // are expected and we don't want to spam the terminal.
      })
    }

    wireWs(ws)

    process.on("SIGINT", () => {
      // In PTY mode, Ctrl-C SHOULD go to the child. The terminal
      // emulator forwards \x03 directly through stdin. SIGINT here
      // only fires when stdin isn't a TTY — in which case we detach.
      try {
        ws.close(1000, "sigint")
      } catch {
        // ignore
      }
    })
  })
}
