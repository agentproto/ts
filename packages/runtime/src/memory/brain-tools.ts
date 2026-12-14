/**
 * MCP tools that expose the per-workspace brain to agents.
 *
 * Three tools over the shared {@link WorkspaceBrains} registry:
 *
 *   - `workspace_brain_query`  — BM25 recall over a workspace's ingested
 *                                conversations (dispatch to the provider).
 *   - `workspace_brain_status` — how many sessions a workspace has ingested.
 *   - `workspace_brain_ingest` — manually trigger ingestion (a session, or
 *                                every known-but-uningested session).
 *
 * Every tool resolves its target workspace the same way: an explicit
 * `workspace` argument wins; otherwise the calling session's own workspace is
 * used (from its descriptor's `workspaceSlug`). Resolution applies the bucket
 * membership rule, so an unregistered slug degrades to `default` rather than
 * pointing a brain at an arbitrary path.
 *
 * Node scope (AIP-34): a hit is a fragment of one session's transcript, and a
 * session belongs to the node of its ground. A caller scoped to a node only
 * receives hits from sessions whose node is visible to it; the filter runs
 * before the top-K cut, and a hit whose session cannot be placed is dropped,
 * never served unscoped. A caller that cannot be identified is refused. A host
 * call, and a session whose ground lies in no declared tree, are not filtered.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { assertServed, callerScopes, type CallerScope, type CallerScopes } from "../permissions/caller-scope.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { archivedInclusiveRegistry, sessionRefSchema, resolveSessionRef } from "../sessions/ref.js"
import type { WorkspaceBrains } from "./workspace-brains.js"

/** MCP clients commonly stringify booleans; coerce so both the boolean
 *  `true`/`false` and the string literals `"true"`/`"false"` are accepted. */
const mcpBool = z.preprocess(
  v => (v === "true" ? true : v === "false" ? false : v),
  z.boolean(),
)

export interface RegisterBrainToolsOptions {
  /** The shared per-workspace brain registry. */
  brains: WorkspaceBrains
  /** Registry used to resolve the calling session's own workspace. */
  registry: SessionsRegistry
  /** The calling agent session id (from `?callerSessionId=` on `/mcp`). */
  callerSessionId?: string
  /** Whose node scope filters the answers. Missing or refused: every tool refuses. */
  callerScope?: CallerScope
  /** Where trees are read from. Default: the daemon's shared instance. */
  scopes?: CallerScopes
}

/** First page asked of the provider for a node-scoped caller, doubled until enough allowed hits remain. */
const SCOPED_FETCH_FLOOR = 100
const SCOPED_FETCH_CEILING = 3200

function refusal(tool: string, err: unknown) {
  return {
    content: [
      { type: "text" as const, text: `${tool} ${err instanceof Error ? err.message : String(err)}` },
    ],
    isError: true as const,
  }
}

/** Resolve the target workspace: explicit arg wins, else the caller's slug.
 *  Falls back to `default` when neither resolves to a registered bucket. */
function resolveTargetWorkspace(
  brains: WorkspaceBrains,
  registry: SessionsRegistry,
  callerSessionId: string | undefined,
  explicit?: string,
): string {
  let callerSlug: string | undefined
  if (callerSessionId) {
    const desc = registry.findByIdOrName(callerSessionId)
    callerSlug = desc?.workspaceSlug
  }
  return brains.resolveWorkspaceSlug(explicit, callerSlug)
}

export function registerBrainTools(server: McpServer, opts: RegisterBrainToolsOptions): void {
  const { brains, registry, callerSessionId, callerScope } = opts
  const scopes = opts.scopes ?? callerScopes
  const walled = callerScope?.kind === "session" && callerScope.node !== undefined

  const hitVisible = (hit: { metadata?: Record<string, unknown> }): boolean => {
    const sid = hit.metadata?.sessionId
    if (typeof sid !== "string") return false
    const cwd = registry.get(sid)?.cwd
    if (cwd === undefined) return false
    return scopes.pathVisible(callerScope, cwd)
  }

  // ── workspace_brain_query ────────────────────────────────────────
  server.tool(
    "workspace_brain_query",
    "Search a workspace's 'brain' — the ingested transcripts of its agent " +
      "sessions — and get ranked keyword (BM25) hits. Use this to recall what " +
      "a workspace's sessions actually did: decisions, APIs, files touched, " +
      "problem areas. Resolves the target workspace as the explicit `workspace` " +
      "argument, else the calling session's own workspace. Returns hits with " +
      "source id, score, and a text snippet.",
    {
      query: z.string().min(1).describe("Natural-language / keyword query."),
      topK: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max hits to return. Default 10."),
      workspace: z
        .string()
        .optional()
        .describe(
          "Workspace slug whose brain to query. Omit to use the calling session's workspace.",
        ),
    },
    async input => {
      try {
        assertServed(callerScope)
      } catch (err) {
        return refusal("workspace_brain_query:", err)
      }
      const workspace = resolveTargetWorkspace(brains, registry, callerSessionId, input.workspace)
      try {
        const brain = brains.getBrain(workspace)
        const provider = brain.getProvider()
        let result: Awaited<ReturnType<typeof provider.query>>
        if (walled) {
          const wanted = input.topK ?? 10
          let fetch = Math.max(SCOPED_FETCH_FLOOR, wanted * 10)
          for (;;) {
            const asked = await provider.query({ query: input.query, topK: fetch })
            const allowed = asked.hits.filter(hitVisible)
            const exhausted = asked.hits.length < fetch || fetch >= SCOPED_FETCH_CEILING
            if (allowed.length >= wanted || exhausted) {
              result = { ...asked, hits: allowed.slice(0, wanted) }
              break
            }
            fetch *= 2
          }
        } else {
          result = await provider.query({
            query: input.query,
            ...(input.topK !== undefined ? { topK: input.topK } : {}),
          })
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ workspace, ...result }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `workspace_brain_query failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true as const,
        }
      }
    },
  )

  // ── workspace_brain_status ──────────────────────────────────────
  server.tool(
    "workspace_brain_status",
    "Report how current a workspace's brain is: how many sessions are indexed, " +
      "how many known-but-pending remain, how many were skipped as permanently " +
      "unavailable (no transcript ever reachable — bash PTYs, GC'd transcripts; " +
      "retry one explicitly with `workspace_brain_ingest`'s `sessionId`), how many " +
      "already-indexed sources were ingested under an older pipeline/chunking " +
      "version than the code running now (`staleSources` — a chunking fix does " +
      "NOT retroactively apply to old data; re-ingest those explicitly), total " +
      "bytes, and whether the index is query-ready. Resolves the workspace as " +
      "the explicit `workspace` argument, else the calling session's own workspace.",
    {
      workspace: z
        .string()
        .optional()
        .describe("Workspace slug. Omit to use the calling session's workspace."),
    },
    async input => {
      try {
        assertServed(callerScope)
      } catch (err) {
        return refusal("workspace_brain_status:", err)
      }
      const workspace = resolveTargetWorkspace(brains, registry, callerSessionId, input.workspace)
      try {
        const status = await brains.getBrain(workspace).status()
        return {
          content: [{ type: "text" as const, text: JSON.stringify(status) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `workspace_brain_status failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true as const,
        }
      }
    },
  )

  // ── workspace_brain_ingest ──────────────────────────────────────
  server.tool(
    "workspace_brain_ingest",
    "Manually ingest conversations into a workspace's brain. When `sessionId` " +
      "is given, ingest that one session (pass `reindex:true` to re-ingest even " +
      "if already indexed); otherwise ingest every known-but-not-yet-indexed " +
      "session for the workspace (pass `reindexStale:true` to ALSO force-reingest " +
      "every already-indexed session whose pipeline/chunking version is behind " +
      "the code running now). The daemon already auto-ingests on session exit — " +
      "this is for backfilling or repair. The response's `staleSources` field " +
      "(and `staleSources` in `workspace_brain_status`) reports how many indexed " +
      "sources are behind the current pipeline version, regardless of whether " +
      "`reindexStale` was used to refresh them.",
    {
      workspace: z
        .string()
        .optional()
        .describe("Workspace slug. Omit to use the calling session's workspace."),
      ...sessionRefSchema(z),
      reindex: mcpBool
        .optional()
        .describe(
          "When `sessionId` is set and it was already ingested, force a re-ingest " +
            "from the current transcript. Default false. Pass `true` or the " +
            'string "true" to enable.',
        ),
      reindexStale: mcpBool
        .optional()
        .describe(
          "When `sessionId` is NOT set (backlog mode), also force-reingest every " +
            "already-indexed session whose pipeline version is older than the " +
            'code running now. Default false. Pass `true` or the string "true" ' +
            "to enable.",
        ),
    },
    async input => {
      try {
        assertServed(callerScope)
      } catch (err) {
        return refusal("workspace_brain_ingest:", err)
      }
      const workspace = resolveTargetWorkspace(brains, registry, callerSessionId, input.workspace)
      try {
        const brain = brains.getBrain(workspace)
        const anyRef =
          input.sessionId !== undefined || input.idOrName !== undefined || input.slug !== undefined
        const ref = resolveSessionRef(archivedInclusiveRegistry(registry), input)
        if (anyRef && !ref.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `workspace_brain_ingest: no session "${input.sessionId ?? input.idOrName ?? input.slug}" found`,
              },
            ],
            isError: true as const,
          }
        }
        if (ref.ok) {
          const result = await brain.ingestSession(ref.id, input.reindex === true)
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ workspace, result }),
              },
            ],
            ...(result.ok ? {} : { isError: true as const }),
          }
        }
        const report = await brain.ingestPending({ reindexStale: input.reindexStale === true })
        return {
          content: [{ type: "text" as const, text: JSON.stringify(report) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `workspace_brain_ingest failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true as const,
        }
      }
    },
  )
}
