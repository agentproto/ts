/**
 * Pane rendering for the `agentproto sessions --watch` dashboard: the
 * sidebar, the DETAIL pane, the events-strip summaries and the ANSI-aware
 * width helpers. Moved verbatim out of `../sessions.ts`, which re-exports
 * the public names.
 */
import { basename } from "node:path"
import type { SessionDescriptor } from "@agentproto/runtime"
import { humaniseDelta } from "../_daemon-helpers.js"
import {
  isStaleRunning,
  isTerminalSession,
  sessionRowLabel,
  statusLabel,
  truncate,
  type PresenceRenderSession,
} from "../sessions.js"

export function renderSidebar(
  rows: SessionDescriptor[],
  cursor: number,
  width: number,
  height: number,
  c: Record<string, string>,
  statusTone: (s: PresenceRenderSession) => string,
  attentionDelaySec?: number,
): string[] {
  const out: string[] = []
  out.push(`${c.bold}SESSIONS${c.reset} ${c.dim}(${rows.length})${c.reset}`)
  out.push("")
  if (rows.length === 0) {
    out.push(`${c.dim}  (none — spawn one)${c.reset}`)
  } else {
    const now = Date.now()
    for (let i = 0; i < rows.length && out.length < height; i++) {
      const r = rows[i]!
      const selected = i === cursor
      const marker = selected ? `${c.cyan}▸${c.reset}` : " "
      const ptyBadge = r.pty
        ? `${c.green}PTY${c.reset}`
        : `${c.dim}   ${c.reset}`
      const label = sessionRowLabel(r)
      const tone = statusTone(r)
      const age = humaniseDelta(now - new Date(r.startedAt).getTime())
      const labelTrunc = truncate(label, 18)
      const line =
        `${marker} ${ptyBadge} ${labelTrunc.padEnd(18)} ${tone}${statusLabel(r, attentionDelaySec).padEnd(7)}${c.reset} ${c.dim}${age.padStart(4)}${c.reset}`
      out.push(selected ? line : line)
    }
  }
  while (out.length < height) out.push("")
  void width
  return out.slice(0, height)
}

export function renderDetail(
  s: SessionDescriptor | undefined,
  width: number,
  height: number,
  c: Record<string, string>,
  preview: string[] | undefined,
): string[] {
  const out: string[] = []
  if (!s) {
    out.push(`${c.bold}DETAIL${c.reset}`)
    out.push("")
    out.push(`${c.dim}  no session selected${c.reset}`)
  } else {
    const now = Date.now()
    out.push(`${c.bold}DETAIL${c.reset}`)
    out.push("")
    const kw = (k: string): string => `${c.dim}${k.padEnd(10)}${c.reset}`
    out.push(`  ${kw("id")} ${s.id}`)
    if (s.name) out.push(`  ${kw("name")} ${c.bold}${s.name}${c.reset}`)
    out.push(`  ${kw("kind")} ${s.kind}${s.pty ? ` ${c.green}(pty)${c.reset}` : ""}`)
    const stale = isStaleRunning(s)
    out.push(
      `  ${kw("status")} ${stale ? c.amber : ""}${s.status}${
        stale ? ` ⚠ dead pid${c.reset}` : ""
      }`,
    )
    const turnsDone = s.turnsCompleted ?? 0
    out.push(
      `  ${kw("activity")} ${
        s.awaitingPermission
          ? `${c.amber}! permission held${c.reset}`
          : s.busy
          ? `${c.green}● busy${c.reset}`
          : s.awaitingInput
            ? `${c.amber}? awaiting input${c.reset}`
            : turnsDone > 0
              ? `${c.dim}○ idle (${turnsDone} turn${turnsDone === 1 ? "" : "s"} done)${c.reset}`
              : `${c.dim}idle${c.reset}`
      }`,
    )
    // Usage line — same cost/token/context data MCP's session_usage and
    // agent_sessions_list already expose over JSON, surfaced here so the
    // interactive dashboard doesn't force a drop to --json for it.
    // Omitted entirely (not zeroed) when the adapter hasn't reported any
    // usage yet — see SessionDescriptor.costUsd's doc comment.
    const usageParts: string[] = []
    if (s.costUsd !== undefined) usageParts.push(`$${s.costUsd.toFixed(4)}`)
    if (s.tokensIn !== undefined || s.tokensOut !== undefined) {
      usageParts.push(`${s.tokensIn ?? 0} in / ${s.tokensOut ?? 0} out tok`)
    }
    if (s.contextUsed !== undefined && s.contextSize !== undefined && s.contextSize > 0) {
      usageParts.push(
        `ctx ${Math.round((s.contextUsed / s.contextSize) * 100)}%`,
      )
    }
    if (usageParts.length > 0) {
      out.push(`  ${kw("usage")} ${c.dim}${usageParts.join(" · ")}${c.reset}`)
    }
    out.push(`  ${kw("workspace")} ${s.workspaceSlug}`)
    if (s.cwd) out.push(`  ${kw("cwd")} ${c.dim}${truncate(s.cwd, width - 14)}${c.reset}`)
    // Which worktree the agent is in — the edge recorded at spawn (see
    // SessionDescriptor.worktreePath), not re-derived from `cwd` here: the
    // worktree may already be gone. The id pins the generation and is absent
    // for a worktree made by a bare `git worktree add`; `cwd` above carries
    // the exact directory when it's a subdir of the root shown here.
    if (s.worktreePath) {
      out.push(
        `  ${kw("worktree")} ${truncate(basename(s.worktreePath), width - 14)}` +
          (s.worktreeId ? ` ${c.dim}${s.worktreeId}${c.reset}` : ""),
      )
    }
    out.push(`  ${kw("command")} ${c.dim}${truncate(s.command, width - 14)}${c.reset}`)
    out.push(`  ${kw("pid")} ${s.pid ?? "—"}`)
    out.push(`  ${kw("started")} ${humaniseDelta(now - new Date(s.startedAt).getTime())} ago`)
    if (s.lastOutputAt)
      out.push(
        `  ${kw("last out")} ${humaniseDelta(now - new Date(s.lastOutputAt).getTime())} ago`,
      )
    if (s.exitCode !== undefined)
      out.push(`  ${kw("exit code")} ${s.exitCode}`)

    // Resume info — captured ids so the user can verify the
    // continuity machinery actually saw what it needed. claudeResumeId
    // is the most-useful one (provider-native resume); ACP id is the
    // fallback. Both displayed when present.
    if (s.adapterSlug) {
      out.push(`  ${kw("adapter")} ${s.adapterSlug}`)
    }
    // Verifiability: the resolved billing-auth mode + a non-secret
    // credential fingerprint (never the raw secret) — see
    // `credentialFingerprint` in @agentproto/runtime's spawn-defaults.ts.
    // Absent for adapters that don't resolve an explicit credential.
    if (s.auth) {
      out.push(`  ${kw("auth")} ${c.dim}${s.auth.fingerprint}${c.reset}`)
    }
    if (s.adapterSessionId) {
      out.push(
        `  ${kw("acp id")} ${c.dim}${truncate(s.adapterSessionId, width - 14)}${c.reset}`,
      )
    }
    if (s.resumeMetadata) {
      for (const [k, v] of Object.entries(s.resumeMetadata)) {
        out.push(
          `  ${kw(shortKey(k))} ${c.green}${truncate(String(v), width - 14)}${c.reset}`,
        )
      }
    }

    out.push("")
    if (s.status === "running" || s.status === "starting") {
      const isTerm = isTerminalSession(s)
      out.push(
        `  ${c.dim}Enter to attach${isTerm ? ` (PTY)` : ""} · s story${c.reset}`,
      )
    } else if (
      s.status === "exited" ||
      s.status === "killed" ||
      s.status === "error"
    ) {
      out.push(`  ${c.dim}R to restart${c.reset}`)
    }

    // Preview: last N lines from the session's ring buffer, fetched
    // by the dashboard in the background. Helps the user see what
    // the session was doing without committing to an attach.
    if (preview && preview.length > 0) {
      out.push("")
      out.push(`  ${c.dim}── recent output ──${c.reset}`)
      for (const line of preview) {
        out.push(`  ${c.dim}${truncate(line, width - 4)}${c.reset}`)
      }
    }
  }
  while (out.length < height) out.push("")
  return out.slice(0, height)
}

/** Compact display label for resumeMetadata keys. */
export function shortKey(k: string): string {
  // claudeResumeId → "claude id", hermesResumeId → "hermes id", …
  const m = k.match(/^([a-z]+)ResumeId$/i)
  return m ? `${m[1]!.toLowerCase()} id` : k
}

/**
 * Reduce a RuntimeEvent to a one-liner for the events strip. Returns
 * null for events we don't want to surface (heartbeat-error spam,
 * etc).
 */
export function summariseEvent(ev: Record<string, unknown>): string | null {
  const type = typeof ev.type === "string" ? ev.type : "?"
  switch (type) {
    case "boot":
      return `boot · ${(ev.workspace as string | undefined)?.split("/").pop() ?? "?"}`
    case "remote-log":
      return `tunnel: ${truncate(String(ev.line ?? ""), 60)}`
    case "session-spawn":
      return `spawn ${ev.id ?? "?"}`
    case "session-exit":
      return `exit ${ev.id ?? "?"} (${ev.exitCode ?? "?"})`
    case "heartbeat-error":
      return `heartbeat error ${truncate(String(ev.error ?? ""), 40)}`
    default:
      return `${type}`
  }
}

export function shortTime(iso: string): string {
  try {
    const d = new Date(iso)
    return `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`
  } catch {
    return "??:??:??"
  }
}

/**
 * Build a left/right justified row that NEVER overflows `cols`. When
 * left + right would exceed the width, the right side is dropped
 * first (it's metadata — keep the title). When even the left side
 * is too wide, truncate with `…`. Without this, the row wraps and
 * pushes the rest of the screen down by a line.
 */
export function fitRow(left: string, right: string, cols: number): string {
  const leftLen = stripAnsi(left).length
  const rightLen = stripAnsi(right).length
  if (leftLen + 1 + rightLen <= cols) {
    return left + " ".repeat(cols - leftLen - rightLen) + right
  }
  if (leftLen <= cols) {
    return left + " ".repeat(Math.max(0, cols - leftLen))
  }
  return truncateAnsi(left, cols)
}

/**
 * Right-pad a possibly-ANSI-containing string to a target VISIBLE
 * width. Plain `String.prototype.padEnd` counts ANSI escape bytes
 * as visible characters, which pushes the next column right of its
 * intended position by however many bytes of color codes are in the
 * string. This helper counts visible chars only.
 */
export function padEndVisible(s: string, width: number): string {
  const visible = stripAnsi(s).length
  if (visible >= width) return s
  return s + " ".repeat(width - visible)
}

export function truncateAnsi(s: string, max: number): string {
  // ANSI escapes are zero-width so truncation should account for them.
  // Simple approach: strip, count visible, slice raw to roughly the
  // same prefix. Good enough for header / footer fixed strings.
  const visible = stripAnsi(s).length
  if (visible <= max) return s
  // Pessimistic: just cut to `max` chars; rare case anyway.
  return s.slice(0, max - 1) + "…"
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "")
}
