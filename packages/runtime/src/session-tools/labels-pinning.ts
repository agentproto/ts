import { z } from "zod"
import { resolveSessionLabels, SessionLabelsInputError, sessionLabelsInputShape } from "../sessions/labels.js"
import { operatorDigestStale } from "../sessions/operator.js"
import { collectSubtree } from "../agent-tools.js"
import { sessionRefSchema, SessionSlugTakenError } from "../sessions/ref.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { mcpBool, resolveSessionDesc, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerLabelsPinningTools(ctx: SessionToolsContext): void {
  const { server, registry, callerScope } = ctx
  // ── session_labels ──────────────────────────────────────────────
  // Narrow read: session ids in, `{id, label?, operatorLabel?, adapter?,
  // state?}` out. Exists so an app UI can list it in `ui.tools` instead of
  // `session_list`. See session-labels.ts; details: tool_help {name:"session_labels"}.
  server.tool(
    "session_labels",
    "Look up the display label of 1 to 100 sessions by id. Read-only, cheap, and " +
      "returns nothing but `{id, label?, operatorLabel?, adapter?, state?}` per id, " +
      "in input order (an unknown id gives `{id}` alone). Details: tool_help {name:\"session_labels\"}.",
    sessionLabelsInputShape,
    async input => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(resolveSessionLabels(registry, input.ids)) }] }
      } catch (err) {
        if (!(err instanceof SessionLabelsInputError)) throw err
        return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true }
      }
    }
  )

  // ── session_rename ──────────────────────────────────────────────
  // The headless twin of the VS Code rename UX + `PATCH /sessions/:id`.
  // Pure display state (the descriptor's `title`/`label`) — never touches the
  // live agent — so, like archive, it just resolves + scopes + delegates to
  // the registry, which trims/caps, persists, and emits `session:renamed`.
  server.tool(
    "session_rename",
    "Set or clear a session's user-facing name — the label the sessions tree, " +
      "transcript header, and tab show. `label` out-ranks `title` in that " +
      "display chain, so a user rename should write `label` (the default a UI " +
      "picks) to be sure it shows; `title` is the auto-derived first-sentence " +
      "fallback. For EACH of `title`/`label`: a non-empty string sets it " +
      "(trimmed + length-capped), an empty string clears it (reverting to the " +
      "derived title / a friendly `adapter · id` fallback), and omitting it " +
      "leaves that field untouched. `slug` is the session's addressable handle " +
      "(what `sessionId | idOrName | slug` resolve elsewhere; here address the " +
      "target with `sessionId` or `idOrName`): it is lowercased and " +
      "hyphenated, and it is refused with `slug_taken` when a live session " +
      "already holds it, never renamed to `-2`. Persists across daemon restarts. " +
      "Does NOT rename the adapter-native session or touch the running agent.",
    {
      ...sessionRefSchema(z),
      label: z
        .string()
        .optional()
        .describe(
          "New label (the winning display field). Empty string clears it. " +
            "Omit to leave the label untouched.",
        ),
      title: z
        .string()
        .optional()
        .describe(
          "New title (the auto-derived fallback slot). Empty string clears it, " +
            "reverting to the first-sentence derivation. Omit to leave it untouched.",
        ),
      slug: z
        .string()
        .optional()
        .describe(
          "The NEW addressable slug (not a way to address the session), slugified " +
            "(lowercase letters, digits, `-`). " +
            "Refused with `slug_taken` when a live session holds it. Omit to " +
            "leave the slug untouched; it cannot be cleared.",
        ),
    },
    async input => {
      // Address by id or name only: here `slug` is the NEW handle, not an
      // addressing key. `idOrName` still resolves a session by its current slug.
      const ref = {
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.idOrName !== undefined ? { idOrName: input.idOrName } : {}),
      }
      const prev = resolveSessionDesc(registry, ref)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `no session "${sessionRefQuery(ref)}" found`,
                ...(sessionRefQuery(ref) === ""
                  ? { message: "session_rename: address the session with `sessionId` or `idOrName`; `slug` is the new slug." }
                  : {}),
              }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive — a scoped orchestrator
      // may only rename sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_rename: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only rename sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      if (input.title === undefined && input.label === undefined && input.slug === undefined) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "nothing_to_rename",
                message: "session_rename: supply at least one of `title`, `label` or `slug`.",
                ok: false,
                sessionId: prev.id,
              }),
            },
          ],
          isError: true,
        }
      }
      if (input.slug !== undefined && input.slug.trim() === "") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "slug_empty",
                message: "session_rename: `slug` cannot be cleared; omit it to leave the slug as it is.",
                ok: false,
                sessionId: prev.id,
              }),
            },
          ],
          isError: true,
        }
      }
      try {
        const desc = registry.renameSession(prev.id, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
        })
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        if (err instanceof SessionSlugTakenError) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "slug_taken",
                  message: `session_rename: ${err.message}`,
                  ok: false,
                  sessionId: prev.id,
                  slug: err.slug,
                  heldBy: err.heldBy,
                }),
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            {
              type: "text",
              text: `session_rename: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_set_keepalive ───────────────────────────────────────
  // The headless twin of `agent_start`'s `keepAlive` spawn option — lets an
  // already-running session opt in/out of the idle-reaper exemption after
  // the fact (e.g. a supervisor that only realizes it needs to park once
  // it's already spawned). Modeled EXACTLY on session_rename: resolve +
  // subtree-scope + delegate to the registry, which flips the field and
  // persists.
  server.tool(
    "session_set_keepalive",
    "Set or clear a session's idle-reaper exemption. When `keepAlive` is " +
      "true, the idle-reaper (`isReapable`) never auto-retires this session " +
      "no matter how long it sits idle — for a supervisor that legitimately " +
      "parks waiting on a child or a scheduled wake, which otherwise looks " +
      "identical to a finished session. Set false to clear the exemption. " +
      "Persists across daemon restarts. Does NOT touch the running agent.",
    {
      ...sessionRefSchema(z),
      keepAlive: mcpBool.describe(
        "true to exempt this session from the idle-reaper, false to clear " +
          "the exemption.",
      ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_rename — a scoped orchestrator
      // may only touch sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_set_keepalive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only update sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.setKeepAlive(prev.id, input.keepAlive)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_set_keepalive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_role_refresh ──────────────────────────────────────────
  // AIP-42 hot role refresh — the generic version of the ad-hoc "re-read
  // AGENT.md and push a replace-your-role notice" mechanism an app like
  // Orchestrator used to hand-roll for its own personas. Only works for a
  // session spawned with `agentId`/`agentPath` (carries
  // `meta.agentManifestPath`); modeled on session_set_keepalive: resolve +
  // subtree-scope + delegate to the registry, which does the reload/diff/
  // push. Changed role text is STEERED into the live session; a changed
  // tool list is only reported — restarting is the caller's call, never
  // automatic.
  server.tool(
    "session_role_refresh",
    "Re-read a manifest-spawned session's AGENT.md and apply what changed, " +
      "without a restart. AIP-42 agents are rendered ONCE at spawn — editing " +
      "a live session's AGENT.md otherwise has no effect on it at all. This " +
      "diffs a fresh render against the fingerprint recorded at spawn (or " +
      "the last refresh): a changed ROLE (body/persona/boundaries/traits " +
      "text) is pushed into the live session as a steer notice telling it " +
      "to adopt the new text without replying to the user about it — " +
      "`roleChanged` reports whether that happened. A changed `tools` list " +
      "is only REPORTED (`toolsChanged: true`) and never applied: stdio MCP " +
      "servers are fixed at spawn, so a tools change needs an actual " +
      "`session_restart` to take effect. Pass `dryRun: true` to see what " +
      "would change without pushing anything. Fails with " +
      "`not_manifest_spawned` for a session that wasn't spawned with " +
      "`agentId`/`agentPath`. Pass `operatorDigest` (the current digest of " +
      "the session's AIP-46 operator, from the host that composes the agent) " +
      "to also get `operatorStale`: true when it differs from the digest " +
      "recorded at spawn. The daemon has no operator resolver, so it never " +
      "computes that digest itself.",
    {
      ...sessionRefSchema(z),
      dryRun: mcpBool
        .optional()
        .describe("true to compute the diff without pushing a notice or updating the recorded fingerprint."),
      operatorDigest: z
        .string()
        .min(1)
        .optional()
        .describe("Current digest of this session's operator; adds `operatorStale` to the answer."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_set_keepalive — a scoped
      // orchestrator may only touch sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_role_refresh: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only refresh sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const outcome = await registry.refreshAgentRole(prev.id, {
        ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
      })
      const operatorStale = operatorDigestStale(prev.operatorDigest, input.operatorDigest)
      const operatorReport =
        prev.operator !== undefined
          ? {
              operator: prev.operator,
              ...(prev.operatorDigest !== undefined ? { recordedOperatorDigest: prev.operatorDigest } : {}),
              ...(input.operatorDigest !== undefined ? { currentOperatorDigest: input.operatorDigest } : {}),
              ...(operatorStale !== undefined ? { operatorStale } : {}),
            }
          : {}
      return {
        content: [{ type: "text", text: JSON.stringify({ sessionId: prev.id, ...outcome, ...operatorReport }) }],
      }
    }
  )

  // ── session_role_watch ──────────────────────────────────────────
  // Opt-in, event-driven companion to session_role_refresh: watches the
  // manifest file (fs.watch, debounced — never polls) and refreshes
  // automatically on every change. Off by default — a session is only
  // watched after this is called explicitly.
  server.tool(
    "session_role_watch",
    "Start or stop an automatic `session_role_refresh` on every change to a " +
      "manifest-spawned session's AGENT.md file. Event-driven (a filesystem " +
      "watch, debounced ~400ms), not a poll. `enabled: true` starts it " +
      "(replacing any existing watch for this session); `false` stops it. " +
      "Off by default and in-memory only — a daemon restart drops the " +
      "watch; call this again after a restart if you still want it. " +
      "Returns false for a session with no `meta.agentManifestPath` " +
      "(not manifest-spawned) or an unknown session.",
    {
      ...sessionRefSchema(z),
      enabled: mcpBool.describe("true to start watching, false to stop."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_role_watch: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only watch sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const started = registry.setAgentRoleWatch(prev.id, input.enabled)
        return {
          content: [{ type: "text", text: JSON.stringify({ sessionId: prev.id, watching: started }) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_role_watch: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_set_pinned ──────────────────────────────────────────
  // A quiet favorite flag — sorts a session to the top of the CLI table / VS
  // Code webview list, and exempts it from the idle reaper.
  // Modeled EXACTLY on session_set_keepalive (itself modeled on
  // session_rename): resolve + subtree-scope + delegate to the registry,
  // which flips the field and persists. Deliberately does NOT touch
  // keepAlive or any notification path — see `SessionDescriptor.pinned`'s doc.
  server.tool(
    "session_set_pinned",
    "Set or clear a session's list-visibility pin. When `pinned` is true, " +
      "the session sorts to the top of `agentproto sessions` and the VS Code " +
      "sessions webview's dedicated Pinned group. Set false to clear it. " +
      "Persists across daemon restarts. A pinned session is never stopped " +
      "by the idle reaper (pinned means never stopped); it does not set " +
      "keepAlive, emit any notification, or touch the running agent.",
    {
      ...sessionRefSchema(z),
      pinned: mcpBool.describe(
        "true to pin this session to the top of the list, false to unpin it.",
      ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_rename / session_set_keepalive
      // — a scoped orchestrator may only touch sessions it (transitively)
      // spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_set_pinned: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only update sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.setPinned(prev.id, input.pinned)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_set_pinned: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_reorder_pinned ─────────────────────────────────────────
  // Manually reorder the pinned group — the MCP twin of `POST
  // /sessions/pinned/order`. Modeled on session_set_pinned: resolve each id,
  // subtree-scope ALL of them, then delegate to the registry, which assigns
  // positions 0..n-1 in the given order, persists, and emits
  // `session:pinned-reordered`. Pure ordering state — never touches the
  // live agent or keepAlive.
}
