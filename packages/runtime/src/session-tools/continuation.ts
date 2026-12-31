import { z } from "zod"
import { promptAttribution, requestTurnOrigin, runAsTask } from "../messaging/turn-origin.js"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { mayRenewCostCap } from "../sessions/cost-cap.js"
import { SELF_COMMAND_MAX_ARGS, planSelfCommand } from "../sessions/self-command.js"
import { HANDOFF_CONTEXT_MODES, HandoffError, performSessionHandoff } from "../orchestration/session-handoff.js"
import { checkDrive } from "../permissions/drive-gate.js"
import { computeContextPct, withContextPolicy } from "../lifecycle/context-continuity.js"
import { buildContextCheckpoint, persistCheckpoint } from "../lifecycle/context-checkpoint.js"
import { ContinueFreshSpawnError, continueAgentSessionFresh } from "../lifecycle/continue-fresh.js"
import { SessionMigrateError, migrateSandboxSession, summarizeMigration } from "../lifecycle/migrate.js"
import { sessionRefSchema } from "../sessions/ref.js"
import { adapterDeprecation } from "../harness-alias.js"
import type { SessionToolsContext } from "./context.js"
import { refString, resolveSessionDesc, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerContinuationTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope, callerSessionId, resolveAgentAdapter, buildSpawnDeps, checkpointSources } = ctx
  // ── session_checkpoint ───────────────────────────────────────────
  server.tool(
    "session_checkpoint",
    "Build and persist a structured context-continuity checkpoint for a " +
      "session. The checkpoint is a bounded handoff document saved next to " +
      "the session's events.jsonl; the original transcript is never discarded.",
    {
      ...sessionRefSchema(z),
      notes: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Operator notes to carry over verbatim in the checkpoint's `notes` " +
            "section — decisions, constraints, anything the next session must know."
        ),
      askSource: z
        .boolean()
        .optional()
        .describe(
          "Ask the live source session to summarise itself (goal, decisions, " +
            "tests, risks, next step) as a short handoff turn before the " +
            "checkpoint is built. Default true; ignored (falls back to " +
            "transcript extraction) when the session is dead, busy or doesn't " +
            "answer within ~60s. Set false to avoid sending the session a prompt."
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      // No resolved policy: checkpointed under the defaults, as the HTTP route does.
      const { source, policy } = withContextPolicy(desc)
      const pct = computeContextPct(desc.contextSize, desc.contextUsed, desc.model) ?? policy.continueFreshAtPct
      const checkpoint = await buildContextCheckpoint(source, {
        contextPct: pct,
        registry,
        sources: checkpointSources,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
      })
      await persistCheckpoint(checkpoint)
      registry.noteCheckpointWritten(desc.id)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                sessionId: desc.id,
                checkpointId: checkpoint.checkpointId,
                checkpointPath: checkpoint.checkpointPath,
                schemaVersion: checkpoint.schemaVersion,
                contextPct: checkpoint.contextPct,
                nextAction: checkpoint.nextAction,
                handoffTurn: checkpoint.handoffTurn,
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // ── session_continue_fresh ───────────────────────────────────────
  server.tool(
    "session_continue_fresh",
    "Spawn a NEW agent session that continues the work of an existing " +
      "session with a structured checkpoint as its initial prompt. By " +
      "default the new session uses the same harness, model, " +
      "route, access profile, posture, effort, and cwd: pass `harness` " +
      "(deprecated alias `adapter`), `model`, and/or `access.profileRef` to override any of " +
      "those three axes, enabling a CROSS-harness handoff (e.g. claude-code " +
      "-> opencode). An overridden axis is validated for model x profile " +
      "eligibility the same way `agent_start` validates it — an ineligible " +
      "profile or an adapter that can't reach the model fails the spawn " +
      "instead of silently landing on a wrong wallet or a 404. The original " +
      "session is linked via `continuedFrom`/`continuedTo`, its transcript " +
      "is preserved, and the new descriptor carries `handoff: { fromHarness, " +
      "toHarness, at }` recording which harness the checkpoint moved from/to.",
    {
      ...sessionRefSchema(z),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Override the harness slug for the fresh session: the " +
            "cross-harness handoff axis (e.g. 'opencode'). Omitted -> carried " +
            "forward from the prior session, unchanged."
        ),
      adapter: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Deprecated alias of `harness` (`harness` wins when both are set); " +
            "removed in the next major of @agentproto/runtime. Using it adds a warning."
        ),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model for the fresh session (route-identity ref)."),
      access: z
        .object({
          profileRef: z
            .string()
            .min(1)
            .describe(
              "Attach this NAMED auth profile to the fresh session. Rejected " +
                "400 if it's not eligible for the resolved (adapter x route)."
            ),
        })
        .optional()
        .describe("Switch the fresh session's billing wallet to a named auth profile."),
      notes: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Operator notes to carry over verbatim in the checkpoint's `notes` " +
            "section — decisions, constraints, anything the next session must know."
        ),
      askSource: z
        .boolean()
        .optional()
        .describe(
          "Ask the live source session to summarise itself (goal, decisions, " +
            "tests, risks, next step) as a short handoff turn before the " +
            "checkpoint is built. Default true; ignored (falls back to " +
            "transcript extraction) when the session is dead, busy or doesn't " +
            "answer within ~60s. Set false to avoid sending the session a prompt."
        ),
    },
    async input => {
      if (!resolveAgentAdapter) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "session_continue_fresh requires an adapter resolver; none is configured.",
              }),
            },
          ],
          isError: true,
        }
      }
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      // Drive gate (drive-gate.ts): the fresh-continuation target may only be
      // driven by its owner (the session that spawned it, or the operator),
      // itself, an ancestor, or an `allowPromptFrom` grantee. An explicit
      // `session:control` grant may admit another caller.
      const freshCaller = effectiveCallerSessionId(callerScope, callerSessionId)
      const freshOwnerGate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: freshCaller,
        target: desc,
        tool: "session_continue_fresh",
      })
      if (!freshOwnerGate.ok) {
        return {
          content: [{ type: "text", text: `session_continue_fresh: ${freshOwnerGate.message}` }],
          isError: true,
        }
      }
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await continueAgentSessionFresh(spawnDeps, withContextPolicy(desc).source, {
          ...(input.harness !== undefined ? { harness: input.harness } : {}),
          ...(input.adapter !== undefined ? { adapter: input.adapter } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
          sources: checkpointSources,
          renewCostCap: mayRenewCostCap(freshCaller, desc),
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  continuedFrom: result.continuedFrom,
                  continuedTo: result.descriptor.id,
                  checkpointId: result.checkpoint.checkpointId,
                  checkpointPath: result.checkpoint.checkpointPath,
                  handoff: result.descriptor.handoff,
                  ...(input.adapter !== undefined
                    ? { warnings: [`session_continue_fresh: ${adapterDeprecation("adapter", "harness")}`] }
                    : {}),
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `continue fresh failed: ${err instanceof Error ? err.message : String(err)}`,
              }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── session_command_self ─────────────────────────────────────────
  server.tool(
    "session_command_self",
    "Run a harness slash-command (/compact, /clear, /model <id>, ...) ON YOURSELF. " +
      "A session can't type into itself, and can't compact in the middle of a turn: " +
      "the command is QUEUED on your own prompt queue and runs when your current turn " +
      "ENDS, exactly as if the operator had typed it. Only commands the adapter " +
      "manifest allows for your harness (`capabilities.selfCommands`) and that your " +
      "harness currently advertises (`session_commands`) are accepted; anything else " +
      "returns a clear refusal with the allowed list. A session whose policy sets " +
      "`contextContinuity.compactRequiresOperator` still can't compact itself.",
    {
      command: z.string().min(1).describe('Command name, with or without the slash: "compact", "/clear", "model".'),
      args: z.string().max(SELF_COMMAND_MAX_ARGS).optional().describe('One-line arguments, e.g. "claude-fable-5-2" for /model.'),
    },
    async input => {
      const asError = (obj: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        isError: true as const,
      })
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      if (!caller) {
        return asError({
          error:
            "session_command_self: the calling session can't be identified (it only works from a session). " +
            "An operator drives a session with agent_prompt.",
        })
      }
      const desc = registry.get(caller)
      if (!desc || desc.kind !== "agent-cli") {
        return asError({ error: `session_command_self: "${caller}" is not a live agent-cli session.` })
      }
      const slug = desc.harness ?? desc.adapterSlug
      let allow: readonly string[] | undefined
      try {
        const resolved = slug && resolveAgentAdapter ? await resolveAgentAdapter(slug) : null
        allow = resolved?.selfCommands
      } catch {
        allow = undefined
      }
      const plan = planSelfCommand({
        command: input.command,
        ...(input.args !== undefined ? { args: input.args } : {}),
        harness: slug,
        allow,
        available: desc.availableCommands,
      })
      if (!plan.ok) return asError({ error: plan.message, code: plan.code, allowed: plan.allowed })
      try {
        const selfOrigin = requestTurnOrigin(caller)
        const selfVerified = selfOrigin?.kind === "session" && selfOrigin.verified !== false
        await runAsTask(caller, () => registry.enqueuePrompt(caller, plan.text, { queue: true, source: `agent:${caller}`, origin: "agent" }), { verified: selfVerified })
      } catch (err) {
        return asError({
          error: `session_command_self: "${plan.text}" refused: ${err instanceof Error ? err.message : String(err)}`,
          code: "enqueue_refused",
        })
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              queued: true,
              command: plan.text,
              harness: slug,
              runsAt: "end-of-current-turn",
              note: "It runs when this turn ends; finish your answer first. Check session_context_status afterwards.",
            }),
          },
        ],
      }
    },
  )

  // ── session_handoff ──────────────────────────────────────────────
  server.tool(
    "session_handoff",
    "Hand a session's work to ANOTHER MODEL and/or HARNESS — callable on " +
      "yourself (omit the session ref: \"I'm a Sonnet session, pass me to " +
      "Fable\"). The successor takes over the label, the parent, the children, " +
      "the follows and the declared succession (`succeeds`); the old session is " +
      "closed only after the new one is confirmed running. `context` decides " +
      "how much of the conversation travels: `handoff-summary` (default) = a " +
      "structured status plus the previous session id and how to re-read it " +
      "(`transcript_read`); `harness-compact` = the harness's native /compact, " +
      "then the model switch (in place when the harness stays); `none` = only " +
      "the model, in place, no new session (same harness; refused when the " +
      "harness can't switch live). Model policy and auth-profile " +
      "allow-lists are enforced: a refused model returns an explicit " +
      "`model_refused` and nothing is switched.",
    {
      ...sessionRefSchema(z),
      context: z
        .enum(HANDOFF_CONTEXT_MODES)
        .optional()
        .describe(
          "What travels. `handoff-summary` (default) | `harness-compact` | `none`.",
        ),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Target model (e.g. claude-fable-5-2). Omitted = keep the current model."),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe("Target harness slug (e.g. codex). Omitted = keep the current harness. Not allowed with context `none`."),
      access: z
        .object({ profileRef: z.string().min(1) })
        .optional()
        .describe("Named auth profile (billing wallet) for the successor. Eligibility is validated like agent_start."),
      notes: z
        .string()
        .max(3000)
        .optional()
        .describe(
          "Your own status for the next agent: goal, decisions, what is done, the next step. " +
            "When you hand off YOURSELF this is the summary (you can't be asked mid-turn), so write it.",
        ),
      closeSource: z
        .boolean()
        .optional()
        .describe("Close the old session once the new one runs (default true). Ignored for in-place modes."),
      askSource: z
        .boolean()
        .optional()
        .describe("handoff-summary only: ask the live source to summarise itself first (default true; always false on a self-handoff)."),
    },
    async input => {
      const asError = (obj: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        isError: true as const,
      })
      if (!resolveAgentAdapter) {
        return asError({ error: "session_handoff requires an adapter resolver; none is configured." })
      }
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      const hasRef = Boolean(
        refString(input.sessionId) ?? refString((input as { id?: unknown }).id) ?? refString(input.idOrName) ?? refString(input.slug),
      )
      const desc = hasRef
        ? resolveSessionDesc(registry, input)
        : caller !== undefined
          ? registry.get(caller)
          : undefined
      if (!desc) {
        return asError({
          error: hasRef
            ? `no session "${sessionRefQuery(input)}" found`
            : "session_handoff: no session given and the caller can't be identified — pass sessionId.",
        })
      }
      if (desc.kind !== "agent-cli") {
        return asError({ error: `session "${desc.id}" is not an agent-cli session` })
      }
      const gate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: caller,
        target: desc,
        tool: "session_handoff",
      })
      if (!gate.ok) return asError({ error: `session_handoff: ${gate.message}` })
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await performSessionHandoff(
          {
            spawn: spawnDeps,
            ...(caller !== undefined ? { callerSessionId: caller } : {}),
            sources: checkpointSources,
            ...(opts.cronScheduler
              ? { rearmCrons: (from: string, to: string) => opts.cronScheduler!.rearmSessionTarget(from, to) }
              : {}),
          },
          withContextPolicy(desc).source,
          {
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.access !== undefined ? { access: input.access } : {}),
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
            ...(input.closeSource !== undefined ? { closeSource: input.closeSource } : {}),
            ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
          },
        )
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
      } catch (err) {
        if (err instanceof HandoffError) {
          return asError({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) })
        }
        return asError({ error: `session_handoff failed: ${err instanceof Error ? err.message : String(err)}` })
      }
    },
  )

  // ── session_migrate ──────────────────────────────────────────────
  server.tool(
    "session_migrate",
    "Resume a SANDBOX session on a NEW box from its checkpoint. Boots a fresh " +
      "box from the session's workspace git remote, fetches the work branch " +
      "and the uncommitted-work snapshot the session pushed (commits come " +
      "back as commits, the snapshot's changes as uncommitted changes), " +
      "carries the transcript over as the new session's first prompt, then " +
      "stops the old session and its box if still alive. Same adapter, " +
      "model, access profile and sandbox provider unless overridden. Fails " +
      "with a clear `code` when the session is not a sandbox session, has no " +
      "work branch / workspace git remote, or has no checkpoint that reached " +
      "the remote (or reports uncommitted files that were not delivered); " +
      "the old session is untouched on any failure.",
    {
      ...sessionRefSchema(z),
      sandbox: z
        .string()
        .min(1)
        .optional()
        .describe("Sandbox provider slug for the NEW box (from `list_sandbox_providers`). Default: the old session's."),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model for the new session. Default: the old session's."),
      profile: z
        .string()
        .min(1)
        .optional()
        .describe("Auth profile (billing wallet) for the new session. Default: the old session's."),
      discardUncommitted: z
        .boolean()
        .optional()
        .describe(
          "Proceed even when the latest checkpoint reports uncommitted files that never reached the remote; " +
            "the new box restores only the pushed commits and the uncommitted work is not carried over.",
        ),
    },
    async input => {
      const fail = (error: string, code?: string, details?: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ error, ...(code ? { code } : {}), ...(details ? { details } : {}) }) }],
        isError: true,
      })
      if (!resolveAgentAdapter) return fail("session_migrate requires an adapter resolver; none is configured.")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) return fail(`no session "${sessionRefQuery(input)}" found`, "no_such_session")
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await migrateSandboxSession(spawnDeps, desc, {
          ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.profile !== undefined ? { access: { profileRef: input.profile } } : {}),
          ...(input.discardUncommitted === true ? { discardUncommitted: true } : {}),
          sources: checkpointSources,
        })
        return {
          content: [{ type: "text" as const, text: JSON.stringify(summarizeMigration(result), null, 2) }],
        }
      } catch (err) {
        if (err instanceof SessionMigrateError) return fail(err.message, err.code, err.details)
        if (err instanceof ContinueFreshSpawnError) return fail(err.message, err.code, err.details)
        return fail(`migrate failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )

  // ── session_compact ──────────────────────────────────────────────
  server.tool(
    "session_compact",
    "Best-effort request to the harness to compact the session's context. " +
      "This sends a '/compact' prompt to the live session; adapters that do " +
      "not support compaction will report an error or ignore it. Use this " +
      "opportunistically before continuing fresh.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      const isAlive = desc.status === "running" || desc.status === "starting"
      if (!isAlive) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not live`,
              }),
            },
          ],
          isError: true,
        }
      }
      try {
        const promptCaller = effectiveCallerSessionId(callerScope, callerSessionId)
        const promptOrigin = requestTurnOrigin(promptCaller)
        const promptVerified = promptOrigin?.kind === "session" && promptOrigin.verified !== false
        const attribution = promptAttribution({
          registry,
          targetId: desc.id,
          prompt: "/compact",
          ...(promptCaller ? { claimedId: promptCaller } : {}),
        })
        const compact = () => registry.sendPrompt(desc.id, "/compact", attribution)
        await (promptCaller ? runAsTask(promptCaller, compact, { verified: promptVerified }) : compact())
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                sessionId: desc.id,
                compactRequested: true,
                note: "Compaction is adapter-dependent; verify with session_context_status.",
              }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `compact failed: ${err instanceof Error ? err.message : String(err)}`,
              }),
            },
          ],
          isError: true,
        }
      }
    },
  )

}
