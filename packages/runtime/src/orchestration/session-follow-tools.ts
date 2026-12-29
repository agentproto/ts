/**
 * MCP surface + shared create/remove logic for session-follow:
 * `session_follow` (upsert), `session_unfollow`, `session_follows` (list).
 *
 * `upsertSessionFollow` / `removeSessionFollow` / `followView` are exported
 * so `http-server.ts`'s `POST|GET|DELETE /follows` routes share the exact same
 * validation as the MCP tools — same pattern as `sentinel-tools.ts`.
 *
 * `session_follow`'s `follower` defaults to the calling session (the trusted
 * `?callerSessionId=` of the `/mcp` connection), like `sentinel_watch`.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { opaqueSchema as opaque } from "../tools/tool-schema-opaque.js"
import { resolveTaskDefaults } from "../config/task-defaults.js"
import { matchesSessionGrant } from "../sessions/owner.js"

import {
  FOLLOW_EVENTS,
  FOLLOW_URGENCIES,
  MAX_FOLLOW_BATCH_MS,
  type SessionFollow,
  type SessionFollowInput,
  type SessionFollowStore,
} from "./session-follow-store.js"

// ── Input schema (shared by HTTP + MCP) ──────────────────────────────

const idList = z.array(z.string().min(1)).max(500)

export const followSelectorSchema = z.object({
  sessionIds: idList.optional().describe("Explicit session ids to follow."),
  all: z
    .boolean()
    .optional()
    .describe("Follow every session that exists at event time (covers sessions spawned later)."),
  cwdPrefix: z.string().min(1).optional().describe("Follow sessions whose cwd is this path or below."),
  boardId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Follow task-board changes: wake on a `task-changed` for a task on THIS board " +
        "(created/claimed/status/released by another actor; pure edits ignored). " +
        "Independent of the session selector.",
    ),
  rootOnly: z
    .boolean()
    .optional()
    .describe("Only sessions without a parent. Default true when `all`, else false."),
})

export const followExcludeSchema = z.object({
  sessionIds: idList.optional(),
  labels: z.array(z.string().min(1)).max(500).optional(),
})

/** The per-follow triage block, see `follow-triage.ts`. Off by default.
 *  Strict on purpose: there is no per-follow `classifier` (it executes on the
 *  daemon host: operator config only), so one is rejected, not dropped. */
export const followTriageSchema = z
  .object({
  enabled: z
    .boolean()
    .optional()
    .describe(
      "Classify each event wake/fyi/drop BEFORE a digest may wake you. " +
        "Off by default (the daemon's `follow.triage` default applies when unset).",
    ),
  rules: z
    .object({
      ownTaskChanges: z.boolean().optional().describe("Your own task-board writes → drop."),
      operatorExit: z.boolean().optional().describe("Exits you or the operator asked for → fyi."),
      cronOk: z.boolean().optional().describe("A cron run that finished OK → drop."),
      exitAfterTurnEnd: z
        .boolean()
        .optional()
        .describe(
          "An idle session retired (`idle-reaped` / `guard-reaped`) after a turn-end you already got, with no new turn since → fyi.",
        ),
      reportedTurnEnd: z
        .boolean()
        .optional()
        .describe("A turn-end right after the session reported up to you → drop."),
      emptyTurnEnd: z
        .boolean()
        .optional()
        .describe("An empty/cancelled turn-end superseded by a new turn → fyi."),
      ownPr: z.boolean().optional().describe("A PR opened by one of your own live sessions → fyi."),
    })
    .optional(),
  reportWindowMs: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("How long after a report a turn-end counts as its echo. Default 60000."),
  })
  .strict()

/** Silent-turn markers, see `follow-silent-turns.ts`. */
export const followSilentTurnsSchema = z
  .object({
    texts: z
      .array(z.string().min(1))
      .max(200)
      .optional()
      .describe("Final assistant messages meaning 'nothing to report' (whole message, trimmed, case-insensitive)."),
    tools: z
      .array(z.string().min(1))
      .max(200)
      .optional()
      .describe("Tool names whose call marks a completed turn as a silent no-op."),
  })
  .strict()

export const followInputSchema = z.object({
  follower: z.string().min(1).optional(),
  key: z.string().min(1).max(200).optional(),
  selector: followSelectorSchema,
  exclude: followExcludeSchema.optional(),
  events: z.array(z.enum(FOLLOW_EVENTS)).optional(),
  batchMs: z.number().int().min(0).max(MAX_FOLLOW_BATCH_MS).optional(),
  skipEmptyTurns: z.boolean().optional(),
  excludeFollowerChildren: z.boolean().optional(),
  urgency: z.enum(FOLLOW_URGENCIES).optional(),
  triage: followTriageSchema.optional(),
  silentTurns: followSilentTurnsSchema.optional(),
  expiresAt: z.string().min(1).optional(),
  untilExit: z.boolean().optional(),
  permanent: z.boolean().optional(),
})

export type FollowInputBody = z.infer<typeof followInputSchema>

// ── Shared upsert / remove ───────────────────────────────────────────

export interface SessionFollowDeps {
  store: SessionFollowStore
  /** True when the registry still knows this session id. */
  hasSession: (sessionId: string) => boolean
  /** Default follower when the input omits it (MCP caller's own session). */
  defaultFollower?: string
  /** Parent of a session, when known. Enables the child-follow safety net:
   *  a follow on the follower's own descendant always delivers `turn-end`. */
  parentOf?: (sessionId: string) => string | undefined
  /** The caller may mark a follow `permanent` (operator or one of its delegates). */
  permanentAllowed?: boolean
}

export type UpsertFollowResult =
  | { ok: true; follow: SessionFollow; created: boolean; warnings?: string[] }
  | { ok: false; status: 400 | 404; error: string; message: string }

export function upsertSessionFollow(deps: SessionFollowDeps, raw: unknown): UpsertFollowResult {
  const parsed = followInputSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""
    return { ok: false, status: 400, error: "invalid_input", message: `${where}${issue?.message ?? "invalid input"}` }
  }
  const body = parsed.data
  const follower = body.follower ?? deps.defaultFollower
  if (!follower) {
    return {
      ok: false,
      status: 400,
      error: "no_follower",
      message: "no calling session identity: provide an explicit agentproto `follower`, " +
        "or have the host/bridge attach this chat's per-call identity. Do not guess a previous session id. " +
        "External chats also need a host wake handler; an inbox alone cannot start a Desktop turn",
    }
  }
  const base = { follower: body.follower ?? deps.defaultFollower ?? "", selector: body.selector, ...(body.key ? { key: body.key } : {}), ...(body.exclude ? { exclude: body.exclude } : {}) }
  // Permission is checked against the resulting record: an upsert that would update a permanent follow needs it too.
  if ((body.permanent === true || (base.follower !== "" && deps.store.replacesPermanent(base))) && deps.permanentAllowed !== true) {
    return {
      ok: false,
      status: 400,
      error: "permanent_refused",
      message: "permanent follows are reserved for the operator and its delegated sessions (config defaults.tasks.operatorDelegates)",
    }
  }
  const sel = body.selector
  if (
    !(sel.sessionIds && sel.sessionIds.length > 0) &&
    sel.all !== true &&
    !sel.cwdPrefix &&
    !sel.boardId
  ) {
    return {
      ok: false,
      status: 400,
      error: "invalid_selector",
      message: "selector needs at least one of: sessionIds (non-empty), all: true, cwdPrefix, boardId",
    }
  }
  if (!deps.hasSession(follower)) {
    return { ok: false, status: 404, error: "session_not_found", message: `follower session "${follower}" not found` }
  }
  const unknownSessions = (sel.sessionIds ?? []).filter(id => !deps.hasSession(id))
  if (unknownSessions.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "unknown_sessions",
      message: `selector.sessionIds contains unknown sessions: ${unknownSessions.map(id => JSON.stringify(id)).join(", ")}`,
    }
  }
  // Safe default: a supervisor following its OWN child must be woken when the
  // child finishes a turn. An explicit event list without `turn-end` (only
  // exited/crashed/awaiting-input) would never wake it for a normal finish.
  const warnings: string[] = []
  let events = body.events
  if (events && events.length > 0 && !events.includes("turn-end") && deps.parentOf) {
    const isDescendant = (id: string): boolean => {
      let cur = deps.parentOf?.(id)
      for (let i = 0; cur && i < 32; i++) {
        if (cur === follower) return true
        cur = deps.parentOf?.(cur)
      }
      return false
    }
    const child = (sel.sessionIds ?? []).find(isDescendant)
    if (child) {
      events = [...events, "turn-end"]
      warnings.push(
        `events lacked "turn-end" while following your own child ${child}; added it so you are woken when the child finishes a turn.`,
      )
    }
  }
  const input: SessionFollowInput = {
    follower,
    selector: {
      ...(sel.sessionIds ? { sessionIds: sel.sessionIds } : {}),
      ...(sel.all !== undefined ? { all: sel.all } : {}),
      ...(sel.cwdPrefix ? { cwdPrefix: sel.cwdPrefix } : {}),
      ...(sel.boardId ? { boardId: sel.boardId } : {}),
      ...(sel.rootOnly !== undefined ? { rootOnly: sel.rootOnly } : {}),
    },
    ...(body.key ? { key: body.key } : {}),
    ...(body.exclude ? { exclude: body.exclude } : {}),
    ...(events ? { events } : {}),
    ...(body.batchMs !== undefined ? { batchMs: body.batchMs } : {}),
    ...(body.skipEmptyTurns !== undefined ? { skipEmptyTurns: body.skipEmptyTurns } : {}),
    ...(body.excludeFollowerChildren !== undefined
      ? { excludeFollowerChildren: body.excludeFollowerChildren }
      : {}),
    ...(body.urgency ? { urgency: body.urgency } : {}),
    ...(body.triage ? { triage: body.triage } : {}),
    ...(body.silentTurns ? { silentTurns: body.silentTurns } : {}),
    ...(body.expiresAt ? { expiresAt: body.expiresAt } : {}),
    ...(body.untilExit !== undefined ? { untilExit: body.untilExit } : {}),
    ...(body.permanent === true ? { permanent: true } : {}),
  }
  const { follow, created } = deps.store.upsert(input)
  return { ok: true, follow, created, ...(warnings.length > 0 ? { warnings } : {}) }
}

/** `false` only means "no such follow" (by id or key). */
export function removeSessionFollow(
  deps: Pick<SessionFollowDeps, "store">,
  idOrKey: string,
  follower?: string,
): SessionFollow | undefined {
  return deps.store.remove(idOrKey, follower)
}

/** The wire view of a follow — the record itself (no secrets in it). */
export function followView(follow: SessionFollow): SessionFollow {
  return follow
}

// ── MCP tools ────────────────────────────────────────────────────────

export interface RegisterSessionFollowToolsOptions {
  store: SessionFollowStore
  hasSession: (sessionId: string) => boolean
  /** External sessions receive an inbox digest. */
  sessionKind?: (sessionId: string) => string | undefined
  parentOf?: (sessionId: string) => string | undefined
  /** Immutable operator label of a session (operator-delegate grants). */
  operatorLabelOf?: (sessionId: string) => string | undefined
  codexDesktopWakeEnabled?: (sessionId: string) => boolean
  /** Trusted `?callerSessionId=` of the connecting `/mcp` client. */
  callerSessionId?: string
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>
  isError?: boolean
}

const ok = (body: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: true, ...body }) }],
})
const fail = (code: string, message: string): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, error: code, message }) }],
  isError: true,
})

export function registerSessionFollowTools(server: McpServer, opts: RegisterSessionFollowToolsOptions): void {
  const { store, hasSession, callerSessionId } = opts

  server.tool(
    "session_follow",
    "Wake a session (follower, default: you) when OTHER sessions end a turn, await input, " +
      "exit/crash, or open/merge a PR — no polling. `selector` picks sessions or a task board " +
      "(`boardId`). Unknown `selector.sessionIds` are rejected with `unknown_sessions`. Details: tool_help {name:\"session_follow\"}.",
    {
      follower: z.string().optional().describe("Session to wake. Defaults to the calling session."),
      key: z.string().optional().describe("Stable key: re-posting it updates the follow in place."),
      selector: opaque(followSelectorSchema).describe("Which sessions (or task board) to follow."),
      exclude: opaque(followExcludeSchema).optional().describe("Sessions to ignore, by id or label."),
      events: z
        .array(z.enum(FOLLOW_EVENTS))
        .optional()
        .describe("Event kinds. Default: all but opt-in `task-burst`."),
      batchMs: z.number().int().optional().describe("Coalescing window in ms. Default 15000."),
      skipEmptyTurns: z.boolean().optional().describe("Drop silent no-op turns. Default true."),
      urgency: z
        .enum(FOLLOW_URGENCIES)
        .optional()
        .describe(
          'Digest delivery. Default "next-turn" (wakes the follower). "fyi" parks digests in the inbox without starting a turn.',
        ),
      untilExit: z
        .boolean()
        .optional()
        .describe("`sessionIds` selector: end the follow once they all ended. Default true."),
      excludeFollowerChildren: z.boolean().optional().describe(
        "Ignore the follower's own descendants. Default true.",
      ),
      triage: opaque(followTriageSchema).optional().describe(
        "Triage each event wake/fyi/drop before a digest may wake you (off by default).",
      ),
      silentTurns: opaque(followSilentTurnsSchema).optional().describe(
        "Silent-turn markers (final texts / tool names): a completed turn matching one is dropped like an empty turn. Never hides a question, error, awaiting-input turn or PR event.",
      ),
      expiresAt: z
        .string()
        .optional()
        .describe("ISO expiry; default 7 days."),
      permanent: z.boolean().optional().describe("Never expires; operator/delegates only."),
    },
    async (input: Record<string, unknown>) => {
      // An unattributed root `/mcp` call is the operator; an attributed one must be a delegate.
      const permanentAllowed = !callerSessionId ||
        matchesSessionGrant((await resolveTaskDefaults()).operatorDelegates, callerSessionId, id => opts.operatorLabelOf?.(id), opts.parentOf)
      const result = upsertSessionFollow(
        { store, hasSession, permanentAllowed, ...(opts.parentOf ? { parentOf: opts.parentOf } : {}), ...(callerSessionId ? { defaultFollower: callerSessionId } : {}) },
        input,
      )
      if (!result.ok) return fail(result.error, `session_follow: ${result.message}`)
      const external = opts.sessionKind?.(result.follow.follower) === "external"
      const codex = external && opts.codexDesktopWakeEnabled?.(result.follow.follower)
      return ok({
        created: result.created,
        follow: followView(result.follow),
        ...(result.warnings ? { warnings: result.warnings } : {}),
        ...(codex ? { delivery: {
          mode: "codex-desktop-ipc",
          wakesFollower: true,
          message: "Agentproto may wake this allowlisted local Codex Desktop chat when idle. Digests stay in the inbox until the chat acknowledges them.",
        } } : external ? { delivery: {
          mode: "external-inbox",
          wakesFollower: false,
          message: "The digest reaches the follower's agentproto inbox. Its host must consume it and queue a turn in that chat; agentproto cannot wake a Desktop chat by itself.",
        } } : {}),
      })
    },
  )

  server.tool(
    "session_unfollow",
    "Stop a follow by its id (fol_...) or by its key; a key is scoped to your own follows (a follow created for another follower is removed by its fol_ id). An unknown id is reported, not thrown.",
    { id: z.string().describe("Follow id (fol_...), or a key of one of your own follows.") },
    async ({ id }: { id: string }) => {
      const removed = removeSessionFollow({ store }, id, callerSessionId)
      if (!removed) return fail("not_found", `session_unfollow: no follow "${id}"`)
      return ok({ removed: true, id: removed.id })
    },
  )

  server.tool(
    "session_follows",
    "List session follows (selector, events, batch window). Optionally only those waking one follower.",
    { follower: z.string().optional().describe("Only follows whose follower is this session.") },
    async ({ follower }: { follower?: string }) =>
      ok({ follows: store.list(follower ? { follower } : undefined).map(followView) }),
  )
}
