/**
 * `agentproto sessions restart` and the dashboard's inline restart: rebuild
 * a session's spawn body from its descriptor, resume when possible, fall
 * back to a fresh start when the adapter rejects the resume id. Moved
 * verbatim out of `../sessions.ts`.
 */
import { parseArgs } from "node:util"
import http from "node:http"
import type { SessionDescriptor } from "@agentproto/runtime"
import {
  decideRestartStrategy,
  augmentWithFsResume,
  describeResumePath,
  tokenizeCommand,
  RESUME_ID_REJECTED_RE,
  RESUME_CONNECTION_LOST_RE,
} from "@agentproto/runtime/resume-strategies"
import {
  discoverDaemon,
  printNoDaemonError,
  httpPostJson,
  httpGetJson,
  type DaemonEndpoint,
  describeDaemonError,
} from "../_daemon-helpers.js"
import { describeRestartFailure, explain401, runAttach } from "../sessions.js"

/**
 * Restart a session without exiting the watch loop. Mirrors what
 * `runRestart` does — looks up the descriptor, picks the right
 * route, sends the body — but returns a short status string for
 * the dashboard's flash banner instead of writing to stderr / exit
 * code. Errors propagate so the caller can format the message.
 *
 * For agent-cli sessions we attempt to resume the conversation via
 * the prior adapter session id. Adapters (claude-code, hermes)
 * persist that id only AFTER the first turn — a session killed
 * before it had any conversation reports "Resource not found" on
 * resume. In that case we automatically retry the same shape WITHOUT
 * resumeSessionId so the user at least gets their command back; the
 * banner makes the fallback explicit so they know history was lost.
 */
export async function restartSessionInline(
  endpoint: DaemonEndpoint,
  prev: RestartDescriptor,
): Promise<string> {
  const augmented = await augmentWithFsResume(prev)
  const built = buildRestartBody(augmented)
  return executeRestartWithFallback(endpoint, augmented, built)
}

/**
 * The slice of a descriptor the restart path reads. A session unknown to the
 * daemon registry only has an id, so everything past `id`, `kind`,
 * `command` and `startedAt` is optional; a full `SessionDescriptor` satisfies it.
 */
export type RestartDescriptor = Pick<SessionDescriptor, "id" | "kind" | "command" | "startedAt"> &
  Partial<
    Pick<
      SessionDescriptor,
      | "adapterSlug"
      | "adapterSessionId"
      | "adapterConfigDir"
      | "argv"
      | "contextContinuity"
      | "cwd"
      | "label"
      | "name"
      | "nativeTerminalResume"
      | "pty"
      | "resumable"
      | "resumeMetadata"
      | "slug"
      | "workspaceSlug"
    >
  >

interface RestartBody {
  url: string
  body: Record<string, unknown>
}

/**
 * Translate the shared `decideRestartStrategy` decision into a
 * `{url, body}` REST call — the CLI-specific half (cols/rows come from
 * the attached terminal). The daemon's `session_restart` MCP tool runs
 * the same decision in-process instead of shaping an HTTP body.
 *
 * `preferNativeTerminal` mirrors `session_restart`'s own opt-in (session-
 * tools.ts): an agent-cli/ACP-origin session defaults to ACP-level resume,
 * never a surprise provider-native terminal (its isolated config dir was
 * never TUI-onboarded — see `decideRestartStrategy`'s doc). Omitted here ⇒
 * false, same default.
 */
export function buildRestartBody(
  prev: RestartDescriptor,
  preferNativeTerminal = false,
  autoCompactAtTokens?: number,
): RestartBody {
  const strategy = decideRestartStrategy(prev, { preferNativeTerminal })
  if (strategy.kind === "unsupported") {
    throw new Error(`${prev.id} is a ${strategy.reason}`)
  }
  if (strategy.kind === "agent") {
    // Carry the context-continuity policy across the restart (a restarted
    // session must not silently lose its autocompact threshold), and let
    // `--auto-compact-at-tokens` override just that one field.
    const prevContinuity = prev.contextContinuity as Record<string, unknown> | undefined
    const continuity =
      prevContinuity || autoCompactAtTokens !== undefined
        ? {
            ...(prevContinuity ?? {}),
            ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
          }
        : undefined
    return {
      url: "__agent__",
      body: {
        adapter: prev.adapterSlug,
        cwd: prev.cwd ?? undefined,
        workspaceSlug: prev.workspaceSlug,
        ...(strategy.resumeSessionId
          ? { resumeSessionId: strategy.resumeSessionId }
          : {}),
        ...(prev.label ? { label: prev.label } : {}),
        ...(continuity ? { contextContinuity: continuity } : {}),
      },
    }
  }
  const argv =
    strategy.kind === "pty-native"
      ? strategy.argv
      : Array.isArray(prev.argv)
        ? prev.argv
        : tokenizeCommand(prev.command)
  return {
    url: "__pty__",
    body: {
      argv,
      cwd: prev.cwd ?? undefined,
      workspaceSlug: prev.workspaceSlug,
      cols: process.stdout.columns ?? 80,
      rows: process.stdout.rows ?? 24,
      // Carry the addressable handle across the restart (`slug ?? name`); a
      // post-slug row never writes `name`, so forwarding only `name` would
      // lose the `--name <handle>` on every restart.
      ...((prev.slug ?? prev.name) ? { slug: prev.slug ?? prev.name } : {}),
      ...(prev.label ? { label: prev.label } : {}),
    },
  }
}

async function executeRestartWithFallback(
  endpoint: DaemonEndpoint,
  prev: RestartDescriptor,
  built: RestartBody,
): Promise<string> {
  const url =
    built.url === "__pty__"
      ? `${endpoint.url}/sessions/terminal`
      : `${endpoint.url}/sessions/agent`
  try {
    const next = await httpPostJson<SessionDescriptor>(
      url,
      built.body,
      endpoint.token,
    )
    const path = describeResumePath(prev)
    return `restarted ${prev.id} → ${next.id}${
      next.name ? ` (${next.name})` : ""
    }${path ? ` (${path})` : ""}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Adapter doesn't recognize the resume id — typically means the
    // session never got past the spawn (no turn happened) — or it took its
    // transport down mid-resume. Either way the stored conversation can't be
    // rehydrated; retry without resume so the user at least gets the command
    // back. Same pair of triggers as `restartAgentSession`'s own fallback.
    if (
      built.body.resumeSessionId &&
      (RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
    ) {
      const { resumeSessionId, ...rest } = built.body
      void resumeSessionId
      const next = await httpPostJson<SessionDescriptor>(
        url,
        rest,
        endpoint.token,
      )
      return `restarted ${prev.id} → ${next.id}${
        next.name ? ` (${next.name})` : ""
      } (fresh — resume not available)`
    }
    throw err
  }
}

/**
 * `agentproto sessions restart <id-or-name>` — respawn a session
 * from history. Looks up the descriptor (alive or historical),
 * clones its kind/argv/cwd/workspace/name/label, and starts a fresh
 * instance via the matching route (/sessions/terminal for PTY,
 * /sessions/agent for ACP agents).
 *
 * The new session gets a new id but reuses the original `name`
 * (which the daemon freed when the old session became
 * killed/exited). Output buffers are NOT carried over — we only
 * persist descriptor metadata, not byte streams.
 */

/**
 * `--max-cost-usd <n>` sets a new cost ceiling for everything the session has
 * spent; the daemon refuses an amount that is not above it.
 *
 * `--auto-compact-at-tokens <n>` sets the ABSOLUTE context threshold
 * (tokens) at which an idle session is compacted automatically. Non-numeric input is
 * refused here rather than silently becoming the default.
 */
export function parseAutoCompactTokens(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`--auto-compact-at-tokens must be a number >= 0, got "${raw}"`)
  }
  return Math.round(n)
}

export async function runRestart(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      attach: { type: "boolean" },
      json: { type: "boolean" },
      "no-color": { type: "boolean" },
      "prefer-native-terminal": { type: "boolean" },
      model: { type: "string" },
      "access-profile": { type: "string" },
      "auto-compact-at-tokens": { type: "string" },
      "max-cost-usd": { type: "string" },
    },
  })
  const id = positionals[0]
  if (!id) {
    process.stderr.write(
      "agentproto sessions restart: missing session id or name.\n" +
        "  Try: agentproto sessions restart claude-tui\n",
    )
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto sessions restart")
    return 2
  }
  const endpoint = report.found

  // Fetch the (possibly historical) descriptor.
  let prev: RestartDescriptor
  // The daemon's memory registry may no longer hold an old session that is
  // still on disk. The daemon's restart route reads the disk index for it,
  // so a 404 here is not final: ask the route, which answers 404 itself when
  // the session is unknown everywhere.
  let unknownToRegistry = false
  try {
    prev = await httpGetJson<SessionDescriptor>(
      `${endpoint.url}/sessions/${encodeURIComponent(id)}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      unknownToRegistry = true
      // No descriptor: the epoch start time is never read (no adapterSlug).
      prev = { id, kind: "agent-cli", command: "", startedAt: new Date(0).toISOString() }
    } else {
      process.stderr.write(`agentproto sessions restart: ${describeDaemonError(msg)}\n`)
      return 1
    }
  }

  const maxCostUsd = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"])
  if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) {
    process.stderr.write(
      `agentproto sessions restart: invalid --max-cost-usd "${values["max-cost-usd"]}", expected a positive USD amount, e.g. --max-cost-usd 60\n`,
    )
    return 2
  }

  let autoCompactAtTokens: number | undefined
  try {
    autoCompactAtTokens = parseAutoCompactTokens(values["auto-compact-at-tokens"])
  } catch (err) {
    process.stderr.write(
      `agentproto sessions restart: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 2
  }
  if (unknownToRegistry && values["prefer-native-terminal"] === true) {
    process.stderr.write(
      `agentproto sessions restart: "${id}" is not in the daemon registry; a native-terminal restart needs its descriptor. ` +
        "Drop --prefer-native-terminal to restart it from the disk index.\n",
    )
    return 2
  }
  const daemonRestart = prev.kind === "agent-cli" && values["prefer-native-terminal"] !== true
  if (!daemonRestart && (values.model || values["access-profile"] || values["max-cost-usd"])) {
    process.stderr.write("agentproto sessions restart: model, access-profile and max-cost-usd overrides require an agent-cli restart.\n")
    return 2
  }
  // The old /sessions/agent respawn dropped the model, wallet, model policy,
  // parent and other immutable spawn fields. The daemon's restart endpoint
  // carries and validates them as one operation. Keep the native-terminal path
  // only for explicit opt-in and original PTY sessions.
  let built: RestartBody
  try {
    built = daemonRestart
      ? {
          url: `${endpoint.url}/sessions/${encodeURIComponent(prev.id)}/restart`,
          body: {
            ...(values.model ? { model: values.model } : {}),
            ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
            ...(values["access-profile"] ? { access: { profileRef: values["access-profile"] } } : {}),
            ...(prev.contextContinuity || autoCompactAtTokens !== undefined
              ? { contextContinuity: {
                  ...prev.contextContinuity,
                  ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
                } }
              : {}),
          },
        }
      : buildRestartBody(
          await augmentWithFsResume(prev),
          values["prefer-native-terminal"] === true,
          autoCompactAtTokens,
        )
  } catch (err) {
    process.stderr.write(
      `agentproto sessions restart: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 2
  }
  const body = built.body
  const url = built.url.startsWith("http")
    ? built.url
    : built.url === "__pty__"
      ? `${endpoint.url}/sessions/terminal`
      : `${endpoint.url}/sessions/agent`

  let next: SessionDescriptor
  let resumeFallback = false
  try {
    next = await httpPostJson<SessionDescriptor>(url, body, endpoint.token)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 401/.test(msg)) {
      process.stderr.write(
        (await explain401(endpoint, "agentproto sessions restart")) + "\n",
      )
      return 1
    }
    if (unknownToRegistry && /HTTP 404/.test(msg)) {
      process.stderr.write(
        `agentproto sessions restart: no session "${id}" found in registry, history or on disk.\n`,
      )
      return 2
    }
    // Adapter doesn't know the resume id, or died mid-resume — retry
    // without it (see `RESUME_CONNECTION_LOST_RE`'s doc).
    if (
      body.resumeSessionId &&
      (RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
    ) {
      try {
        const { resumeSessionId: _, ...rest } = body
        void _
        next = await httpPostJson<SessionDescriptor>(
          url,
          rest,
          endpoint.token,
        )
        resumeFallback = true
      } catch (err2) {
        process.stderr.write(
          `agentproto sessions restart: ${describeRestartFailure(err2 instanceof Error ? err2.message : String(err2))}\n`,
        )
        return 1
      }
    } else {
      process.stderr.write(`agentproto sessions restart: ${describeRestartFailure(msg)}\n`)
      return 1
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(next, null, 2) + "\n")
  } else {
    const lineage = resumeFallback
      ? "fresh — resume not available"
      : next.resumeVia || describeResumePath(prev, {
          preferNativeTerminal: values["prefer-native-terminal"] === true,
        }) || "fresh shape"
    process.stdout.write(
      `agentproto sessions restart: spawned ${next.id}` +
        `${next.name ? ` (${next.name})` : ""} — ${next.command}\n` +
        `  (${lineage} from ${prev.id})\n`,
    )
  }

  const coldRestore = (next as unknown as { coldRestore?: { notRestored?: string[] } }).coldRestore
  if (coldRestore && !values.json) {
    process.stdout.write(
      "  restarted from the disk index (the daemon no longer held this session).\n" +
        `  not restored: ${(coldRestore.notRestored ?? []).join(", ") || "nothing"}\n`,
    )
  }

  if (values.attach) {
    return runAttach({
      endpoint,
      idOrName: next.id,
      colour: !values["no-color"],
    })
  }
  return 0
}
