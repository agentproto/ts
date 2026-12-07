/**
 * The daemon's juror host: one {@link JurorPort} per jury run, each juror a
 * CHILD SESSION of the daemon — spawned through `spawnAgentSession`, waited on
 * with `monitorSessionWait`, stopped through `registry.kill`, exactly the
 * session lifecycle the review host uses (see `session-host-shared.ts`).
 *
 * A juror's session lives for the whole jury: the blind ballot is its first
 * turn, the reveal and every debate round are follow-up prompts in the SAME
 * session. A session that died (killed, crashed) is replaced by a fresh one
 * that is sent the full context again, which the core always supplies.
 *
 * Jurors spawn with role `executor`, `posture: "read-only"`, `worktree: false`
 * and `dedupe: false`, on the lean context profile with no skills, bundles or
 * MCP servers; the working directory is `subject.root` when the
 * subject has files, else a scratch directory owned by the run.
 *
 * The workspace RULES.md is NOT injected into a juror session: it is the
 * operator's own standing text, not something to hand to a third-party model.
 *
 * Guards, all answered as a dropped juror of class `policy` or `spawn`
 * BEFORE anything is sent:
 *   - a Claude juror routed through OpenRouter is refused (Claude always goes
 *     through the Claude Code adapter and a subscription);
 *   - a wallet the provider already declared empty is skipped;
 * and a per-profile semaphore (default 2 jurors at once per access profile)
 * queues turns instead of tripping a shared quota.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AuthProfile } from "@agentproto/auth"
import type { JurorCall, JurorCost, JurorPort, JurorReply, JurorSpec } from "@agentproto/jury"
import type { SessionsRegistry } from "./sessions.js"
import type { SessionEventBus } from "./session-event-bus.js"
import type { EventRing } from "./event-ring.js"
import type { AgentAdapterResolver } from "./http-server.js"
import { cleanAgentLines, spawnAgentSession, type SpawnAgentSessionDeps, type SpawnAgentSessionInput } from "./session-spawn.js"
import { monitorSessionWait } from "./orchestration-tools.js"
import {
  clip,
  createWalletCooldowns,
  openRouterHits,
  readSessionTurn,
  resolveReviewerPreset,
  reviewerModel,
  reviewerProfileRef,
  type PresetLookups,
  type PresetSpawnFields,
  type WalletCooldowns,
} from "./session-host-shared.js"
import type { JuriesFile } from "./jury-config.js"

const CLAUDE_RE = /claude|anthropic|sonnet|opus|haiku/i

/** True for a juror that runs a Claude model or the Claude Code adapter. */
export function isClaudeJuror(spec: Pick<JurorSpec, "harness" | "model" | "family">, fields: PresetSpawnFields): boolean {
  const adapter = fields.adapter ?? spec.harness
  const model = reviewerModel(fields) ?? spec.model
  return (
    (adapter !== undefined && CLAUDE_RE.test(adapter)) ||
    (model !== undefined && CLAUDE_RE.test(model)) ||
    (spec.family !== undefined && CLAUDE_RE.test(spec.family))
  )
}

/** Why a juror may not run, or `undefined`: a Claude juror whose launch would
 *  bill OpenRouter (model id, preset, auth profile or its billing endpoint). */
export async function jurorOpenRouterViolation(
  spec: JurorSpec,
  fields: PresetSpawnFields,
  lookup?: (id: string) => Promise<AuthProfile | undefined>,
): Promise<string | undefined> {
  const { hits, error } = await openRouterHits(spec.spawnPreset, fields, lookup)
  if (error && isClaudeJuror(spec, fields)) return `juror ${spec.id} refused: ${error}`
  if (hits.length === 0 || !isClaudeJuror(spec, fields)) return undefined
  return `juror ${spec.id} refused: a Claude juror may not be routed through OpenRouter (${hits.join(", ")}); Claude runs through the Claude Code adapter and a subscription.`
}

/** FIFO counting semaphores, one per key. */
export class KeyedSemaphore {
  private readonly held = new Map<string, number>()
  private readonly queues = new Map<string, Array<() => void>>()

  /** Resolves with a release function once a slot is free; rejects (and leaves
   *  the queue) when `signal` aborts first. */
  acquire(key: string, limit: number, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const take = () => {
        this.held.set(key, (this.held.get(key) ?? 0) + 1)
        let released = false
        resolve(() => {
          if (released) return
          released = true
          this.held.set(key, (this.held.get(key) ?? 1) - 1)
          this.drain(key, limit)
        })
      }
      if ((this.held.get(key) ?? 0) < limit) return take()
      const queue = this.queues.get(key) ?? []
      const waiter = () => {
        signal?.removeEventListener("abort", onAbort)
        take()
      }
      const onAbort = () => {
        const i = queue.indexOf(waiter)
        if (i >= 0) queue.splice(i, 1)
        reject(new Error("aborted while waiting for a profile slot"))
      }
      queue.push(waiter)
      this.queues.set(key, queue)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  private drain(key: string, limit: number): void {
    const queue = this.queues.get(key)
    while (queue && queue.length > 0 && (this.held.get(key) ?? 0) < limit) queue.shift()!()
  }

  /** Slots in use for `key` (tests, status). */
  inUse(key: string): number {
    return this.held.get(key) ?? 0
  }
}

export interface JurorHostDeps extends PresetLookups {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
  resolveAgentAdapter: AgentAdapterResolver
  spawnDeps?: Partial<SpawnAgentSessionDeps>
  getAuthProfile?: (id: string) => Promise<AuthProfile | undefined>
  /** The host's limits, read per call so a file edit applies without a restart. */
  getLimits: () => Promise<Pick<JuriesFile, "maxConcurrentPerProfile" | "profileLimits">>
  now?: () => number
}

export interface RunJurorPort extends JurorPort {
  /** Every session this run started, in start order. */
  sessionIds(): string[]
  /** Kill every live juror session of the run and remove the scratch dir. */
  close(): Promise<void>
  /** Profiles of the jurors that were launched. */
  readonly usedProfiles: ReadonlySet<string>
}

export interface JurorHost {
  forRun(opts: {
    runId: string
    /** Working directory of the sessions; a scratch dir is made when absent. */
    cwd?: string
    parentSessionId?: string
    /** Cancelled run: stops queued and running turns. */
    signal?: AbortSignal
  }): RunJurorPort
  /** Jurors currently holding a slot of `profile`. */
  inUse(profile: string): number
}

type JurorState = {
  sessionId: string
  /** Cumulative cost already reported, so each turn reports its own delta. */
  reported: { usd: number; tokensIn: number; tokensOut: number }
}

export function createJurorHost(deps: JurorHostDeps): JurorHost {
  const { registry, sessionEvents, eventRing } = deps
  const cooldowns: WalletCooldowns = createWalletCooldowns(deps.now)
  const semaphore = new KeyedSemaphore()

  return {
    inUse: (profile) => semaphore.inUse(profile),
    forRun(run) {
      const states = new Map<string, JurorState>()
      const started: string[] = []
      const usedProfiles = new Set<string>()
      let scratch: string | undefined
      let closed = false

      const kill = (sessionId: string) => {
        try {
          registry.kill(sessionId)
        } catch {
          // already gone
        }
      }
      const archive = (sessionId: string) => {
        try {
          if (!registry.get(sessionId)?.archived) registry.archiveSession(sessionId)
        } catch {
          // best-effort
        }
      }
      /** Buffered output lines of a session (the fallback when no typed
       *  transcript is on disk). */
      const readLines = (sessionId: string): string[] => {
        const lines: string[] = []
        const unsub = registry.attach(sessionId, (line) => {
          lines.push(line)
        })
        unsub?.()
        return lines
      }
      const workdir = async (): Promise<string> => {
        if (run.cwd) return run.cwd
        scratch ??= await mkdtemp(join(tmpdir(), "agp-jury-"))
        return scratch
      }

      /** Cost of the turn that just ended: the growth of the session's
       *  cumulative counters since the last report. */
      const turnCost = (jurorId: string, sessionId: string): JurorCost | undefined => {
        const desc = registry.get(sessionId)
        const state = states.get(jurorId)
        if (!desc || !state) return undefined
        const total = desc.paidCostUsd ?? desc.costUsd ?? 0
        // Billing unknown (no `paidCostUsd`) but a price is known: count it as
        // metered, so a spending cap errs on the side of stopping.
        const tokensIn = desc.tokensIn ?? 0
        const tokensOut = desc.tokensOut ?? 0
        const usd = Math.max(0, total - state.reported.usd)
        const inputTokens = Math.max(0, tokensIn - state.reported.tokensIn)
        const outputTokens = Math.max(0, tokensOut - state.reported.tokensOut)
        state.reported = { usd: total, tokensIn, tokensOut }
        // Metered when something was actually paid; a subscription or free
        // model reports 0 paid (or nothing).
        const metered = desc.paidCostUsd !== undefined ? desc.paidCostUsd > 0 : desc.costUsd !== undefined && desc.costUsd > 0
        return {
          billing: metered ? "metered" : "subscription",
          ...(metered ? { usd } : {}),
          ...(desc.tokensIn !== undefined ? { inputTokens } : {}),
          ...(desc.tokensOut !== undefined ? { outputTokens } : {}),
        }
      }

      async function launchFields(spec: JurorSpec): Promise<PresetSpawnFields | string> {
        if (spec.spawnPreset) {
          const fields = await resolveReviewerPreset(spec.spawnPreset, deps)
          if (!fields) return `preset '${spec.spawnPreset}' not found`
          return {
            ...fields,
            ...(spec.model ? { model: spec.model } : {}),
            ...(spec.profile ? { access: { profileRef: spec.profile } } : {}),
          }
        }
        if (!spec.harness) return "juror has neither `harness` nor `spawnPreset`"
        return {
          adapter: spec.harness,
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.profile ? { access: { profileRef: spec.profile } } : {}),
        }
      }

      async function call(c: JurorCall): Promise<JurorReply> {
        if (closed || run.signal?.aborted) return { ok: false, class: "spawn", message: "jury cancelled" }
        const spec = c.spec
        const fields = await launchFields(spec)
        if (typeof fields === "string") return { ok: false, class: "spawn", message: fields }
        const violation = await jurorOpenRouterViolation(spec, fields, deps.getAuthProfile)
        if (violation) return { ok: false, class: "policy", message: violation }
        const profileRef = reviewerProfileRef(fields)
        const model = reviewerModel(fields)
        const cooling = cooldowns.blocked(profileRef, model)
        if (cooling) {
          return {
            ok: false,
            class: "spawn",
            message: `skipped: auth profile '${profileRef ?? "unknown"}' is exhausted until ${new Date(cooling.until).toISOString()} (${cooling.error})`,
          }
        }

        // A turn is cut short by the call's own deadline, by the run's cancel,
        // or by the core's abort of this call.
        const turnAbort = new AbortController()
        const stop = () => turnAbort.abort()
        run.signal?.addEventListener("abort", stop, { once: true })
        c.signal?.addEventListener("abort", stop, { once: true })
        let release: (() => void) | undefined
        let sessionId: string | undefined
        try {
          const limits = await deps.getLimits()
          const slotKey = profileRef ?? `${fields.adapter ?? spec.harness ?? "none"}:${model ?? ""}`
          try {
            release = await semaphore.acquire(slotKey, (profileRef ? limits.profileLimits[profileRef] : undefined) ?? limits.maxConcurrentPerProfile, turnAbort.signal)
          } catch {
            return { ok: false, class: "spawn", message: "jury cancelled while waiting for a free slot on the access profile" }
          }
          if (profileRef) usedProfiles.add(profileRef)
          const deadline = c.timeoutMs ? Date.now() + c.timeoutMs : undefined
          const timeoutMs = () => (deadline ? Math.max(1, deadline - Date.now()) : 30 * 60_000)

          let state = states.get(c.jurorId)
          let live = state ? registry.get(state.sessionId) : undefined
          if (live && (live.status === "exited" || live.status === "killed" || live.status === "error")) live = undefined
          const since = eventRing.since(Number.MAX_SAFE_INTEGER, { limit: 0 }).nextCursor
          const needsContext = c.freshSession || !live
          const prompt = needsContext ? `${c.context}\n\n${c.prompt}` : c.prompt

          let baselineLines = 0
          if (live && state) {
            sessionId = state.sessionId
            baselineLines = readLines(sessionId).length
            try {
              await registry.enqueuePrompt(sessionId, prompt, { queue: true, steer: false })
            } catch (err) {
              return { ok: false, class: "spawn", message: `could not send the next turn: ${clip(err instanceof Error ? err.message : String(err))}` }
            }
          } else {
            if (state) {
              kill(state.sessionId)
              archive(state.sessionId)
            }
            const spawned = await spawnAgentSession(
              {
                ...deps.spawnDeps,
                registry,
                resolveAgentAdapter: deps.resolveAgentAdapter,
                // The workspace RULES.md is the operator's standing discipline
                // (and may hold personal facts); a juror, often a third-party
                // model, gets only the jury's own instructions.
                resolveWorkspaceRules: async () => ({}),
              },
              {
                ...fields,
                cwd: await workdir(),
                prompt,
                label: `jury:${run.runId}:${c.jurorId}`,
                role: "executor",
                origin: "jury",
                posture: "read-only",
                // Leanest context the runtime allows: a juror needs neither
                // the daemon's MCP tools, nor skills, nor bundles (measured on
                // an opencode juror: ~151k tokens at open, ~6k like this).
                contextProfile: "lean",
                skills: [],
                bundles: [],
                mcpServers: [],
                daemonMount: false,
                worktree: false,
                dedupe: false,
                ...(spec.effort ? { effort: spec.effort } : {}),
                ...(run.parentSessionId ? { parentSessionId: run.parentSessionId } : {}),
              } as SpawnAgentSessionInput,
            )
            if (!spawned.ok) {
              cooldowns.note(profileRef, model, spawned.message)
              return { ok: false, class: "spawn", message: `juror spawn failed (${spawned.code}): ${spawned.message}` }
            }
            sessionId = spawned.descriptor.id
            started.push(sessionId)
            state = { sessionId, reported: { usd: 0, tokensIn: 0, tokensOut: 0 } }
            states.set(c.jurorId, state)
          }
          const id = sessionId
          const onAbort = () => kill(id)
          turnAbort.signal.addEventListener("abort", onAbort, { once: true })
          if (turnAbort.signal.aborted) onAbort()
          try {
            const res = await monitorSessionWait({
              registry,
              sessionEvents,
              eventRing,
              sessionIds: [id],
              event: "any",
              timeoutMs: timeoutMs(),
              since,
            })
            const sid = { sessionId: id, ...transcript(id) }
            if (res.timedOut) {
              kill(id)
              return { ok: false, class: "timeout", message: "no answer in time", cost: turnCost(c.jurorId, id) }
            }
            if (turnAbort.signal.aborted) return { ok: false, class: "spawn", message: "aborted" }
            if (res.event === "exited") {
              return { ok: false, class: "empty", message: `juror session exited before answering (status '${registry.get(id)?.status ?? res.status ?? "unknown"}')` }
            }
            if (res.event === "turn-end" && res.reason === "error") {
              cooldowns.note(profileRef, model, res.error)
              return { ok: false, class: "spawn", message: `juror's turn ended with an error: ${clip(res.error ?? "no error text")}`, cost: turnCost(c.jurorId, id) }
            }
            if (res.event === "turn-end" && res.empty) {
              return { ok: false, class: "empty", message: "juror produced an empty turn (commonly an auth failure or an invalid model id)", cost: turnCost(c.jurorId, id) }
            }
            const turn = await readSessionTurn(registry, id, deadline ?? Date.now() + 30_000, turnAbort.signal)
            const text = (turn ? turn.assistantText : cleanAgentLines(readLines(id).slice(baselineLines)).join("\n")).trim()
            const cost = turnCost(c.jurorId, id)
            if (!text) return { ok: false, class: "empty", message: "juror answered nothing", ...(cost ? { cost } : {}) }
            return { ok: true, text, ...sid, ...(cost ? { cost } : {}) }
          } finally {
            turnAbort.signal.removeEventListener("abort", onAbort)
          }
        } finally {
          run.signal?.removeEventListener("abort", stop)
          c.signal?.removeEventListener("abort", stop)
          release?.()
        }
      }

      const transcript = (sessionId: string): { transcriptPath?: string } => {
        const path = registry.get(sessionId)?.eventsPath
        return path ? { transcriptPath: path } : {}
      }

      return {
        call,
        sessionIds: () => [...started],
        usedProfiles,
        async close() {
          closed = true
          for (const state of states.values()) {
            kill(state.sessionId)
            archive(state.sessionId)
          }
          if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
        },
      }
    },
  }
}
