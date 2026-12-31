import { mcpServerMountsOverrideSchema } from "../spawn/agent-start-schema.js"
import { AGENT_ONLY_RESTART_REFUSAL, agentSessionsOnly } from "../lifecycle/agent-only-restart.js"
import { z } from "zod"
import { getSlug } from "../sessions/contract.js"
import { collectSubtree } from "../agent-tools.js"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { checkDrive } from "../permissions/drive-gate.js"
import { decideRestartStrategy, augmentWithFsResume, describeResumePath, probeNativeTranscript, tokenizeCommand, RESUME_STRATEGIES } from "../lifecycle/resume-strategies.js"
import { restartAgentSession, tryRestartInPlace, resolveResumeAuth, RestartOverrideError, SessionRestartError, sessionRestartErrorPayload, sessionRestartErrorStatus, type RestartOverrides } from "../lifecycle/restart-core.js"
import { sessionRefSchema } from "../sessions/ref.js"
import { mayRenewCostCap } from "../sessions/cost-cap.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { ptyNotConfigured, resolveSessionDesc, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerTerminalRestartTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope, callerSessionId, resolveAgentAdapter, listCatalogModels, loadDefaultsConfig, ptyEnabled } = ctx
  // ── Terminal session tools ─────────────────────────────────────
  // Four tools that mirror the agent-session set but operate on raw
  // PTY sessions (real terminal, ANSI bytes, multi-subscriber). Use
  // these to drive interactive CLIs like `claude` in TUI mode, or
  // for one agent to orchestrate other shells. Read/write/exit
  // happen over the byte ring buffer; the WS at /sessions/:id/pty
  // is the streaming alternative.


  // A restart that failed: a coded failure goes out as the typed payload
  // (`error.code` + human `error.reason` + optional `error.action`, plus the
  // HTTP status it would have used); an uncoded one keeps today's plain
  // `session_restart: <message>` text, so nothing that only reads the message
  // changes its behaviour.
  const restartFailureResult = (
    err: unknown,
    sessionId: string,
  ): { content: Array<{ type: "text"; text: string }>; isError: true } => {
    const typed = sessionRestartErrorPayload(err)
    if (!typed) {
      return {
        content: [
          { type: "text", text: `session_restart: ${err instanceof Error ? err.message : String(err)}` },
        ],
        isError: true,
      }
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...typed,
            status: sessionRestartErrorStatus(err),
            ok: false,
            sessionId,
          }),
        },
      ],
      isError: true,
    }
  }

  // ── session_restart ──────────────────────────────────────────────
  // In-process equivalent of `agentproto sessions restart <id>` — the
  // CLI has to shape an HTTP body and POST it back to this same daemon
  // because it's a separate process; here we can go straight to the
  // registry + adapter resolver. Both sides share `decideRestartStrategy`
  // (resume-strategies.ts) so the two surfaces never diverge on which
  // resume path wins.
  server.tool(
    "session_restart",
    "Respawn a session that has exited or been killed, preferring conversation " +
      "continuity over a blank restart. Looks up the (possibly historical) " +
      "descriptor by id or name — same lookup as `session_list` — and picks " +
      "the same resume strategy `agentproto sessions restart` uses on the CLI: " +
      "ACP-level resume via the adapter's own session id for an agent-cli/ACP-" +
      "origin session (retried as a fresh spawn if the adapter rejects the id " +
      "with \"not found\" — typical when the prior session died before its " +
      "first turn); provider-native resume (spawns a PTY running the " +
      "provider's own resume command, e.g. `claude --resume <id>`) for a " +
      "session that was ITSELF already a raw PTY, or when `preferNativeTerminal` " +
      "explicitly opts an ACP-origin session in (its isolated config dir was " +
      "never TUI-onboarded, so defaulting there can strand the terminal on the " +
      "provider's first-run wizard with no one attached to answer it); else a " +
      "plain PTY re-run for raw terminal sessions with no adapter match. " +
      "Generic `command` sessions have no resume path and return an error. " +
      "Returns the NEW session's descriptor plus `resumedFrom` (the prior id) " +
      "and `resumeVia` (which path was used, empty string for a fresh respawn).",
    {
      ...sessionRefSchema(z),
      cols: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe(
          "PTY cols — only used when the restart resolves to a provider-native " +
            "or plain PTY resume. Default 80."
        ),
      rows: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("PTY rows — same case as `cols`. Default 24."),
      // ── Restart-with-override axes (SPEC §4.3, step 6) — the single path
      //    for all four restart-only axes. Each optional; an omitted axis is
      //    carried forward from the prior session, an axis set here wins.
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model on restart (route-identity ref)."),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max", "ultracode"])
        .optional()
        .describe("Override the reasoning-effort level on restart."),
      access: z
        .object({
          profileRef: z
            .string()
            .min(1)
            .describe("Attach this NAMED auth profile (SPEC §1c). Rejected 400 " +
              "if it's not eligible for the resolved (adapter × route)."),
        })
        .optional()
        .describe("Switch the session's billing wallet to a named auth profile."),
      route: z
        .object({
          gateway: z.string().min(1).describe("Endpoint/gateway id (anthropic|moonshot|…)."),
          baseUrl: z.string().url().optional().describe("Explicit base URL for a custom gateway."),
        })
        .optional()
        .describe("Override the endpoint/gateway rail on restart (access is downstream)."),
      posture: z
        .union([
          z.enum(["default", "plan", "accept-edits", "bypass", "read-only"]),
          z.object({ harnessModeId: z.string().min(1) }),
        ])
        .optional()
        .describe("Override the posture (what the agent may DO) on restart."),
      contextProfile: z
        .string()
        .min(1)
        .optional()
        .describe("Override what enters context (full|lean|…) on restart."),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe("Override the canonical harness slug on restart."),
      mode: z
        .string()
        .min(1)
        .optional()
        .describe("Legacy AIP-45 mode id override, forwarded verbatim to the driver at spawn."),
      mcpServers: mcpServerMountsOverrideSchema
        .optional()
        .describe(
          "FULL REPLACEMENT of the restarted session's MCP server mounts (same shape " +
            "as `agent_start.mcpServers`) — the list passed here is carried verbatim onto " +
            "the restarted session; the old list is NOT merged in. This is the only way to " +
            "change an HTTP-mounted server's config (e.g. a baked-in `?allowTools=` query " +
            "string) — a bare restart clones the original list unchanged. Pass `[]` to " +
            "restart with no mounts at all. A `http`/`sse` entry targeting this daemon's " +
            "own /mcp mount is re-stamped with the NEW session's id at apply time, so a " +
            "copied self-mount URL never resurrects a dead caller identity."
        ),
      maxCostUsd: z
        .number()
        .positive()
        .optional()
        .describe(
          "New cost ceiling in USD for everything the session has spent, earlier restarts and continuations included. " +
            "Must be above what it has spent so far. Raises the cap of a session stopped by `cost-cap-exceeded`; the conversation is resumed.",
        ),
      preferNativeTerminal: z
        .boolean()
        .optional()
        .describe(
          "Explicit opt-in to provider-native terminal resume (e.g. `claude --resume <id>` " +
            "in a raw PTY) for a session that did NOT itself start as a PTY — an agent-cli/ACP " +
            "session's isolated config dir was never TUI-onboarded (no theme/trust state), so " +
            "the resumed terminal can otherwise block forever on the provider's first-run " +
            "wizard with no one attached to answer it. Default false: an ACP-origin session " +
            "always resumes at the ACP level instead. A session that WAS itself already a raw " +
            "PTY still prefers native resume regardless of this flag."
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
      // A restart asked from the owner's page brings an agent session back and nothing else: decided on the row this handler resolved.
      const agentOnly = agentSessionsOnly()
      if (agentOnly && (prev.kind !== "agent-cli" || input.preferNativeTerminal === true)) {
        return { content: [{ type: "text", text: AGENT_ONLY_RESTART_REFUSAL }], isError: true }
      }
      // Subtree scoping (WP4): mirrors agent_kill — a child orchestrator
      // may only restart sessions it (transitively) spawned. Full list
      // (includeArchived) so an archived ancestor doesn't sever the
      // parent→child graph collectSubtree's BFS walks.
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
                    `session_restart: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only restart sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }

      // ── drive gate (drive-gate.ts) - the same drive rule the other drive
      // tools enforce: another agent session (neither the target's owner, the
      // target itself, an ancestor, the operator, nor an `allowPromptFrom`
      // grantee) may not restart it, unless an explicit `session:control`
      // grant admits it. Runs after the scoped-orchestrator subtree gate so
      // orchestrator callers keep their stricter check.
      const restartCaller = effectiveCallerSessionId(callerScope, callerSessionId)
      const restartOwnerGate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: restartCaller,
        target: prev,
        tool: "session_restart",
      })
      if (!restartOwnerGate.ok) {
        return {
          content: [{ type: "text", text: `session_restart: ${restartOwnerGate.message}` }],
          isError: true,
        }
      }

      const renewCostCap = mayRenewCostCap(restartCaller, prev)

      // ── Restart-with-override (step 6) ───────────────────────────
      // Fold the per-axis override inputs into the single overrides map — only
      // present fields. A restart carrying ANY override is a config change that
      // needs auth re-resolution + a fresh descriptor, so it routes through
      // `restartAgentSession` on the FORCED agent path (`forceAgentResume`),
      // bypassing the PTY-native `claude --resume` branch that can't re-resolve
      // billing or apply an axis. A plain restart (no overrides) falls through
      // to the strategy decision below, byte-identical to before.
      const overrides: RestartOverrides = {
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.access !== undefined ? { access: input.access } : {}),
        ...(input.route !== undefined ? { route: input.route } : {}),
        ...(input.posture !== undefined ? { posture: input.posture } : {}),
        ...(input.contextProfile !== undefined ? { contextProfile: input.contextProfile } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.mcpServers !== undefined ? { mcpServers: input.mcpServers } : {}),
        ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
      }
      if (Object.keys(overrides).length > 0) {
        if (!prev.adapterSlug || !resolveAgentAdapter) {
          return restartFailureResult(
            new RestartOverrideError(
              "session_restart: restart-with-override only applies to agent-cli " +
                "sessions (a PTY/command session has no config axes to override).",
            ),
            prev.id,
          )
        }
        try {
          const restarted = await restartAgentSession(registry, resolveAgentAdapter, prev, {
            forceAgentResume: true,
            renewCostCap,
            overrides,
            ...(listCatalogModels ? { listCatalogModels } : {}),
            ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
            ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
          })
          // Cron re-arm: same rule as the plain restart below: the old row
          // is retired, the conversation continues under the NEW id, so a
          // `prompt-session` cron job naming the old id is re-pointed.
          const rearmedCrons = opts.cronScheduler
            ? opts.cronScheduler.rearmSessionTarget(prev.id, restarted.desc.id)
            : []
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ...restarted.desc,
                    resumedFrom: restarted.resumedFrom,
                    resumeVia: restarted.resumeVia,
                    ...(restarted.resumeFallback ? { resumeFallback: true } : {}),
                    ...(restarted.handoff ? { handoff: restarted.handoff } : {}),
                    ...(rearmedCrons.length > 0 ? { rearmedCrons } : {}),
                  },
                  null,
                  2
                ),
              },
            ],
          }
        } catch (err) {
          return restartFailureResult(err, prev.id)
        }
      }

      // ── In-place restart (same-id revival) ────────────────────────
      // An ended-but-resumable agent-cli row first tries the registry's own
      // in-place resume (`triggerResume` — the primitive lazy resume-on-
      // prompt uses): the conversation comes back on the SAME id, no new
      // row, no continuedFrom/continuedTo chain. Only when that is
      //  ineligible (alive / PTY / command / archived / overrides / a
      // resume-capped row) or the resume doesn't take do we fall through
      // to today's strategy decision below, unchanged. `allowDeliberateEnd`
      // is true here: session_restart is an EXPLICIT operator action, so a
      // deliberate end (operator-completed / steward-*) may still be
      // revived in place — the never-revive guard protects the AUTOMATIC
      // path (the sentinel), not a human asking for this session back.
      const inPlace = await tryRestartInPlace(registry, prev, {
        allowDeliberateEnd: true,
        renewCostCap,
      })
      if (inPlace) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...publicSessionDescriptor(inPlace),
                  resumedFrom: prev.id,
                  resumeVia: "in-place",
                  sameId: true,
                },
                null,
                2,
              ),
            },
          ],
        }
      }

      const augmented = await augmentWithFsResume(prev)
      const strategy = decideRestartStrategy(augmented, {
        preferNativeTerminal: input.preferNativeTerminal === true,
      })
      // Trace WHICH restart path was chosen and why — the branching in
      // `decideRestartStrategy` depends on state that can differ between two
      // restarts of the SAME lineage (whether the output sniffer or the fs
      // probe caught a resume id this time, whether the row is still an
      // agent-cli descriptor or has already degraded to a bare PTY from a
      // prior restart), so two consecutive restarts silently landing on
      // different strategies is expected, not a bug — this line is what
      // makes that legible in daemon.log instead of only inferable from argv.
      if (agentOnly && strategy.kind !== "agent") return { content: [{ type: "text", text: AGENT_ONLY_RESTART_REFUSAL }], isError: true }
      console.log(
        `[session_restart] ${prev.id} (kind=${prev.kind}, adapterSlug=${prev.adapterSlug ?? "-"}, ` +
          `pty=${prev.pty === true}, nativeTerminalResume=${prev.nativeTerminalResume === true}) -> ${strategy.kind}` +
          (strategy.kind === "pty-native" ? ` argv=${JSON.stringify(strategy.argv)}` : "") +
          (strategy.kind === "agent"
            ? ` resumeSessionId=${strategy.resumeSessionId ?? "none"}` +
              (strategy.resumeFallback ? " (capability-downgrade fallback, no id attempted)" : "")
            : "") +
          (strategy.kind === "unsupported" ? ` reason="${strategy.reason}"` : "")
      )

      if (strategy.kind === "unsupported") {
        // A refusal, not a crash: hand the client the strategy's own sentence
        // as BOTH the human reason and the detail, under a stable code.
        return restartFailureResult(
          new SessionRestartError("unsupported_strategy", strategy.reason, {
            status: 400,
            reason: strategy.reason,
          }),
          prev.id,
        )
      }

      // cwd resolution mirrors /sessions/agent + /sessions/terminal:
      // the prior descriptor's cwd is authoritative (it's how the
      // session was actually running); fall back to the daemon's own
      // cwd only for a legacy row that predates the field.
      let cwd = prev.cwd
      if (!cwd) {
        cwd = process.cwd()
        console.warn(
          `[session_restart] no cwd on prior descriptor ${prev.id} — falling back to daemon's cwd ${cwd}`
        )
      }

      try {
        if (strategy.kind === "pty-native" || strategy.kind === "pty-plain") {
          if (!ptyEnabled) return ptyNotConfigured("session_restart")
          let argv =
            strategy.kind === "pty-native"
              ? strategy.argv
              : Array.isArray(prev.argv) && prev.argv.length > 0
                ? [...prev.argv]
                : tokenizeCommand(prev.command)
          // Prefer resuming by ABSOLUTE transcript path over a bare
          // conversation id when the provider accepts one
          // (`claude --resume /abs/….jsonl`): the path form works from any
          // directory and doesn't depend on the provider re-deriving the
          // project-slug folder from the spawn cwd. Only when the isolated
          // file verifiably exists — otherwise keep the bare id, which may
          // still resolve via the threaded config-dir env below.
          if (strategy.kind === "pty-native" && prev.adapterSlug) {
            const probe = await probeNativeTranscript(augmented)
            if (probe?.exists) {
              const upgraded = RESUME_STRATEGIES[prev.adapterSlug]?.spawnArgs?.(probe.path)
              if (upgraded) {
                argv = upgraded
                console.log(
                  `[session_restart] ${prev.id} pty-native resume upgraded to absolute transcript path ${probe.path}`
                )
              }
            }
          }
          // Thread the adapter's isolated config dir into the resumed PTY's
          // env so the provider's own native resume looks in the SAME store
          // its transcript actually lives in (see
          // `ConversationStore.configDirEnvVar`'s doc) — this is the fix for
          // the "No conversation found" failure a `claude --resume <id>`
          // hits when it inherits the daemon's ambient (or no) config dir
          // instead of the session's isolated one. `pty-native`: `prev` is
          // still the agent-cli descriptor being restarted, so look up its
          // strategy fresh. `pty-plain`: `prev` is ALREADY a bare PTY row
          // (adapterSlug/adapterConfigDir gone by design), so replay
          // whatever env the earlier hop recorded — see `ptyResumeEnv`'s doc
          // on why that's the only way this survives more than one restart.
          const resume =
            strategy.kind === "pty-native" && prev.adapterSlug
              ? RESUME_STRATEGIES[prev.adapterSlug]
              : undefined
          // A dir that is not really the provider's store (a hermes session
          // older than private homes) is left out: the global one applies.
          const envVarName =
            augmented.adapterConfigDir && resume?.ownsConfigDir?.(augmented.adapterConfigDir) === false
              ? undefined
              : resume?.configDirEnvVar
          const ptyEnv: Record<string, string> | undefined =
            strategy.kind === "pty-native"
              ? envVarName && augmented.adapterConfigDir
                ? { ...resume?.configDirEnv?.(augmented.adapterConfigDir), [envVarName]: augmented.adapterConfigDir }
                : // A pty-native restart of a row that is ITSELF a restarted
                  // PTY (conversation terminal): no adapterConfigDir, but the
                  // env the earlier hop recorded still names the isolated
                  // store — replay it rather than dropping to the global one.
                  prev.ptyResumeEnv
              : prev.ptyResumeEnv
          if (strategy.kind === "pty-native") {
            console.log(
              `[session_restart] ${prev.id} pty-native env: ` +
                (ptyEnv
                  ? `${Object.keys(ptyEnv).join(",")} threaded from adapterConfigDir`
                  : envVarName
                    ? "no adapterConfigDir on descriptor — resume may miss the isolated store"
                    : `adapter "${prev.adapterSlug}" declares no configDirEnvVar — resume uses the global store`)
            )
          }
          // Re-resolve billing-auth for a pty-native resume — same
          // money-safety resolver the "agent" branch uses (`resolveResumeAuth`,
          // session-restart-core.ts), never the daemon's own ambient env. A raw
          // `claude --resume` PTY inherits `process.env` wholesale
          // (sessions.ts's `spawnPty`), so without this it silently picks up
          // whatever conflicting credential (e.g. an ambient `ANTHROPIC_API_KEY`
          // set for some unrelated reason) happens to be in the daemon's own
          // environment instead of THIS session's own resolved auth — the exact
          // ambient-credential leak #824/#490 already closed for the ACP/agent
          // paths. Concretely: an ambient `ANTHROPIC_API_KEY` the session's
          // isolated config dir has never seen trips claude-code's own
          // "detected a custom API key" prompt, which blocks forever with no
          // one attached to answer it. `unsetEnv` scrubs that conflict;
          // `setEnv`/`credential` inject the session's OWN resolved credential.
          let authEnv: Record<string, string> | undefined
          let authUnsetEnv: string[] | undefined
          if (strategy.kind === "pty-native" && prev.adapterSlug && resolveAgentAdapter) {
            const resolvedAdapter = await resolveAgentAdapter(prev.adapterSlug)
            if (resolvedAdapter?.authDescriptor) {
              const { authSpec } = await resolveResumeAuth(prev, resolvedAdapter, {
                adapterSlug: prev.adapterSlug,
                ...(prev.model ? { model: prev.model } : {}),
                ...(prev.route ? { route: prev.route } : {}),
                ...(prev.accessProfile?.profileRef
                  ? { accessProfileRef: prev.accessProfile.profileRef }
                  : {}),
                prefix: "restart",
                ...(loadDefaultsConfig ? { loadDefaultsConfig } : {}),
                ...(listCatalogModels ? { listCatalogModels } : {}),
              })
              if (authSpec) {
                authUnsetEnv = authSpec.unsetEnv
                if (authSpec.credential !== undefined) {
                  authEnv = { [authSpec.setEnv]: authSpec.credential }
                }
              }
            }
          }
          const combinedPtyEnv: Record<string, string> | undefined =
            ptyEnv || authEnv ? { ...ptyEnv, ...authEnv } : undefined
          // Persist the resume lineage onto the STORED descriptor (not just
          // grafted onto this response's JSON, as it used to be) — see
          // `SessionDescriptor.resumedFrom`'s doc for why that matters.
          const desc = registry.spawnPty({
            argv,
            cwd,
            workspaceSlug: prev.workspaceSlug,
            cols: input.cols ?? 80,
            rows: input.rows ?? 24,
            ...(combinedPtyEnv ? { env: combinedPtyEnv } : {}),
            ...(authUnsetEnv && authUnsetEnv.length > 0 ? { unsetEnv: authUnsetEnv } : {}),
            // Carry the addressable handle across the restart: post-PR rows
            // never write `name`, so forwarding only `name` re-mints the slug
            // from label/conversationSlug/"terminal" and silently loses the
            // `--name dev-shell` handle. `getSlug` reads `slug ?? name`, so a
            // legacy named row is migrated onto the slug on restart.
            ...(getSlug(prev) ? { slug: getSlug(prev) } : {}),
            // `replaces` makes the new row take over the slug even while this
            // row is still alive (the PTY restart does not stop it): the plain
            // `slug` forward above is only the fallback when that is refused.
            replaces: prev.id,
            ...(prev.label ? { label: prev.label } : {}),
            // Lineage carry-forward (#session-visibility) — same reasoning as
            // the agent branch in session-restart-core.ts: a restart keeps the
            // logical session's origin/parent/depth rather than resetting it to
            // a bare root.
            ...(prev.origin ? { origin: prev.origin } : {}),
            ...(prev.parentSessionId ? { parentSessionId: prev.parentSessionId } : {}),
            ...(prev.depth !== undefined ? { depth: prev.depth } : {}),
            resumedFrom: prev.id,
            resumeVia: describeResumePath(augmented, {
              preferNativeTerminal: input.preferNativeTerminal === true,
            }),
          })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(publicSessionDescriptor(desc)),
              },
            ],
          }
        }

        // strategy.kind === "agent" — decideRestartStrategy only returns
        // this when `adapterSlug` is set, but TS can't see across the
        // two objects, so re-check at runtime rather than casting.
        if (!prev.adapterSlug) {
          return {
            content: [
              {
                type: "text",
                text: "session_restart: internal error — agent resume strategy without adapterSlug",
              },
            ],
            isError: true,
          }
        }
        if (!resolveAgentAdapter) {
          return {
            content: [
              {
                type: "text",
                text:
                  "session_restart: agent_start is not enabled — the daemon was started " +
                  "without an adapter resolver.",
              },
            ],
            isError: true,
          }
        }
        // Honest decline diagnostics: the caller explicitly asked for a
        // native terminal but the decision still landed on ACP resume.
        // Name the ACTUAL blocker instead of letting the client blame "the
        // transcript could not be recovered" for every fallback — response-
        // only, never persisted. Absent entirely when the caller never
        // opted in (a plain restart's output shape is unchanged).
        let nativeResumeDecline:
          | {
              reason: "capability-missing" | "no-resume-id" | "transcript-not-found"
              probedDir?: string
            }
          | undefined
        if (
          input.preferNativeTerminal === true &&
          prev.adapterSlug &&
          RESUME_STRATEGIES[prev.adapterSlug]?.spawnArgs
        ) {
          if (prev.nativeTerminalResume !== true) {
            // Legacy/pre-capability row: the adapter never stamped
            // `nativeTerminalResume` on this descriptor, so the origin gate
            // was passed but the capability check wasn't.
            nativeResumeDecline = { reason: "capability-missing" }
          } else {
            // A probe result here means an id existed but its exact file
            // didn't (exact-bind never falls through to a sibling); no
            // probe at all means there was never an id to look up.
            const probe = await probeNativeTranscript(augmented)
            nativeResumeDecline = probe
              ? { reason: "transcript-not-found", probedDir: probe.dir }
              : { reason: "no-resume-id" }
          }
        }
        // Shared with the cron scheduler's `prompt-session` action —
        // see session-restart-core.ts. Overrides take the forced-agent path
        // handled earlier, so a restart reaching HERE never carries any.
        const restarted = await restartAgentSession(registry, resolveAgentAdapter, prev, {
          renewCostCap,
          ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
          ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
        })
        // Cron re-arm: the restart retired `prev` and continued the same
        // conversation under `restarted.desc.id`, so a `prompt-session` cron
        // job naming the OLD id would fail its next tick. Its target moves
        // to the successor id (persisted with the job file).
        const rearmedCrons = opts.cronScheduler
          ? opts.cronScheduler.rearmSessionTarget(prev.id, restarted.desc.id)
          : []
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...publicSessionDescriptor(restarted.desc),
                  resumedFrom: restarted.resumedFrom,
                  resumeVia: restarted.resumeVia,
                  ...(restarted.resumeFallback ? { resumeFallback: true } : {}),
                  ...(restarted.handoff ? { handoff: restarted.handoff } : {}),
                  ...(nativeResumeDecline ? { nativeResumeDecline } : {}),
                  ...(rearmedCrons.length > 0 ? { rearmedCrons } : {}),
                },
                null,
                2
              ),
            },
          ],
        }
      } catch (err) {
        return restartFailureResult(err, prev.id)
      }
    }
  )

  // ── session_archive / session_unarchive ─────────────────────────
  // Pure housekeeping over `SessionDescriptor.archived` — no daemon
  // consequence, unlike every other verb above. `archiveSession` carries
  // its own terminal-status guard (sessions.ts), so this handler's job is
  // just lookup + subtree scoping + translating the thrown error.
  server.tool(
    "session_archive",
    "Archive a terminal-status session (exited/killed/error) so it drops " +
      "out of `session_list`'s / `GET /sessions`'s default view — a " +
      "housekeeping flag, not a daemon action: the session's history and " +
      "transcript are untouched and stay fully readable (`session_usage`, " +
      "`agent_export`, or `session_list({ includeArchived: true })`). " +
      "Refuses a still-alive session (running/starting) — archiving one " +
      "would hide it from view while it keeps working unattended. Use " +
      "`session_unarchive` to restore visibility.",
    {
      ...sessionRefSchema(z),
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
      // Subtree scoping (WP4): mirrors session_restart — a scoped
      // orchestrator may only archive sessions it (transitively) spawned.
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
                    `session_archive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only archive sessions it (transitively) spawned.",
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
        const desc = registry.archiveSession(prev.id)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_archive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

}
