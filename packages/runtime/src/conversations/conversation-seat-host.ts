/**
 * The daemon's seat host: one {@link SeatPort} per run, each seat a CHILD
 * SESSION of the daemon — spawned through `spawnAgentSession`, waited on with
 * `monitorSessionWait`, stopped through `registry.kill`, the session lifecycle
 * the review host uses (see `session-host-shared.ts`).
 *
 * It generalises the juror host (`jury-juror-host.ts`): a juror is a seat run
 * in `juror` mode (CONTRACT.md of `@agentproto/conversation`, section 8). Two
 * modes differ ONLY in where a seat works:
 *   - `juror`: the subject's `root` when it has files, else one scratch
 *     directory shared by the run;
 *   - `seat`: a temporary directory of its own per seat, holding ONLY the
 *     seat's package (`instructions.md`, `context.md` and its `files`) — never
 *     the caller's checkout, never another seat's directory.
 *
 * FIXED values of every seat, none of them a request field: role `executor`,
 * `posture: "read-only"`, no worktree, no dedupe, the lean context profile,
 * no skills, no bundles, no MCP server and no daemon mount (a seat cannot
 * call a tool of the daemon), and the workspace RULES.md is NOT injected.
 *
 * Refusals, answered as a dropped seat of class `policy` or `spawn` BEFORE
 * anything is sent:
 *   - a Claude seat routed through OpenRouter (Claude always goes through the
 *     Claude Code adapter and a subscription);
 *   - a wallet the provider already declared empty is skipped;
 * and a per-profile semaphore (default 2 seats at once per access profile)
 * queues turns instead of tripping a shared quota.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import type { AuthProfile } from "@agentproto/auth"
import type { DropClass } from "@agentproto/conversation"
import type { SessionsRegistry } from "../sessions/types.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { EventRing } from "../event-ring.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import { cleanAgentLines, spawnAgentSession, type SpawnAgentSessionDeps, type SpawnAgentSessionInput } from "../spawn/session-spawn.js"
import { monitorSessionWait } from "../orchestration/orchestration-tools.js"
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
} from "../sessions/host-shared.js"

const CLAUDE_RE = /claude|anthropic|sonnet|opus|haiku/i

/** What a seat is: a model behind an access profile (the fields a juror and a participant share). */
export type SeatSpec = {
  readonly id: string
  readonly harness?: string
  readonly model?: string
  readonly profile?: string
  readonly spawnPreset?: string
  readonly effort?: string
  readonly family?: string
}

/** True for a seat that runs a Claude model or the Claude Code adapter. */
export function isClaudeSeat(spec: Pick<SeatSpec, "harness" | "model" | "family">, fields: PresetSpawnFields): boolean {
  const adapter = fields.adapter ?? spec.harness
  const model = reviewerModel(fields) ?? spec.model
  return (
    (adapter !== undefined && CLAUDE_RE.test(adapter)) ||
    (model !== undefined && CLAUDE_RE.test(model)) ||
    (spec.family !== undefined && CLAUDE_RE.test(spec.family))
  )
}

/** Why a seat may not run, or `undefined`: a Claude seat whose launch would
 *  bill OpenRouter (model id, preset, auth profile or its billing endpoint). */
export async function seatOpenRouterViolation(
  spec: SeatSpec,
  fields: PresetSpawnFields,
  lookup?: (id: string) => Promise<AuthProfile | undefined>,
  noun = "seat",
): Promise<string | undefined> {
  const { hits, error } = await openRouterHits(spec.spawnPreset, fields, lookup)
  if (error && isClaudeSeat(spec, fields)) return `${noun} ${spec.id} refused: ${error}`
  if (hits.length === 0 || !isClaudeSeat(spec, fields)) return undefined
  return `${noun} ${spec.id} refused: a Claude ${noun} may not be routed through OpenRouter (${hits.join(", ")}); Claude runs through the Claude Code adapter and a subscription.`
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

export type SeatCost = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly usd?: number
  readonly billing: "metered" | "subscription"
}

/** What a seat is given besides the prompt: the only files its directory holds. */
export type SeatPackage = {
  readonly instructions: string
  readonly context: string
  readonly files?: readonly { readonly path: string; readonly text: string }[]
}

export type SeatCall = {
  readonly seatId: string
  readonly spec: SeatSpec
  /** What to send for this turn. */
  readonly prompt: string
  /** Sent first when the seat's session is new (or was replaced). */
  readonly context: string
  /** True on the first call of this run for this seat, and after a resume. */
  readonly freshSession: boolean
  /** `seat` mode: the package written to the seat's own directory. */
  readonly package?: SeatPackage
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export type SeatReply =
  | {
      readonly ok: true
      readonly text: string
      readonly cost?: SeatCost
      readonly sessionId?: string
      readonly transcriptPath?: string
    }
  | {
      readonly ok: false
      readonly class: DropClass
      readonly message?: string
      readonly cost?: SeatCost
    }

export interface SeatPort {
  call(call: SeatCall): Promise<SeatReply>
}

export interface SeatHostDeps extends PresetLookups {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
  resolveAgentAdapter: AgentAdapterResolver
  spawnDeps?: Partial<SpawnAgentSessionDeps>
  getAuthProfile?: (id: string) => Promise<AuthProfile | undefined>
  /** The host's limits, read per call so a file edit applies without a restart. */
  getLimits: () => Promise<{ maxConcurrentPerProfile: number; profileLimits: Readonly<Record<string, number>> }>
  now?: () => number
}

export interface RunSeatPort extends SeatPort {
  /** Every session this run started, in start order. */
  sessionIds(): string[]
  /** Kill every live seat session of the run and remove the scratch directories. */
  close(): Promise<void>
  /** Profiles of the seats that were launched. */
  readonly usedProfiles: ReadonlySet<string>
}

export interface SeatRunOptions {
  runId: string
  /** `juror`: the shared working directory (a scratch dir is made when absent). Ignored in `seat` mode. */
  cwd?: string
  parentSessionId?: string
  /** Cancelled run: stops queued and running turns. */
  signal?: AbortSignal
  /** Where seats work and how they are labelled; default `seat`. */
  mode?: "juror" | "seat"
}

export interface SeatHost {
  forRun(opts: SeatRunOptions): RunSeatPort
  /** Seats currently holding a slot of `profile`. */
  inUse(profile: string): number
}

type SeatState = {
  sessionId: string
  /** Cumulative cost already reported, so each turn reports its own delta. */
  reported: { usd: number; tokensIn: number; tokensOut: number }
}

/** Write a seat's package into `dir`, and nothing else; paths stay inside `dir`. */
export async function writeSeatPackage(dir: string, pkg: SeatPackage): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "instructions.md"), pkg.instructions, "utf8")
  await writeFile(join(dir, "context.md"), pkg.context, "utf8")
  const root = resolve(dir)
  for (const file of pkg.files ?? []) {
    const target = resolve(root, file.path)
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`file path escapes the seat directory: ${file.path}`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.text, "utf8")
  }
}

export function createSeatHost(deps: SeatHostDeps): SeatHost {
  const { registry, sessionEvents, eventRing } = deps
  const cooldowns: WalletCooldowns = createWalletCooldowns(deps.now)
  const semaphore = new KeyedSemaphore()

  return {
    inUse: (profile) => semaphore.inUse(profile),
    forRun(run) {
      const mode = run.mode ?? "seat"
      const noun = mode === "juror" ? "juror" : "seat"
      const runName = mode === "juror" ? "jury" : "conversation"
      const states = new Map<string, SeatState>()
      const started: string[] = []
      const usedProfiles = new Set<string>()
      const seatDirs = new Map<string, string>()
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
      const workdir = async (c: SeatCall): Promise<string> => {
        if (mode === "juror") {
          if (run.cwd) return run.cwd
          scratch ??= await mkdtemp(join(tmpdir(), "agp-jury-"))
          return scratch
        }
        // One directory per seat, holding only its own package: another seat's
        // package, the caller's checkout and the subject's files are never in it.
        const known = seatDirs.get(c.seatId)
        if (known) return known
        scratch ??= await mkdtemp(join(tmpdir(), "agp-seats-"))
        // The directory name never comes from the seat id (lossy, and `.` / `..` / `a b` vs `a_b` would
        // escape or collide): it is positional, and must be a strict child of the run's scratch root.
        const dir = join(scratch, `seat-${seatDirs.size + 1}`)
        const root = resolve(scratch)
        if (resolve(dir) === root || !resolve(dir).startsWith(root + sep)) throw new Error("seat directory is not inside the run's scratch directory")
        await writeSeatPackage(dir, c.package ?? { instructions: "", context: "" })
        seatDirs.set(c.seatId, dir)
        return dir
      }

      /** Cost of the turn that just ended: the growth of the session's
       *  cumulative counters since the last report. */
      const turnCost = (seatId: string, sessionId: string): SeatCost | undefined => {
        const desc = registry.get(sessionId)
        const state = states.get(seatId)
        if (!desc || !state) return undefined
        const total = desc.paidCostUsd ?? desc.costUsd ?? 0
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

      async function launchFields(spec: SeatSpec): Promise<PresetSpawnFields | string> {
        if (spec.spawnPreset) {
          const fields = await resolveReviewerPreset(spec.spawnPreset, deps)
          if (!fields) return `preset '${spec.spawnPreset}' not found`
          return {
            ...fields,
            ...(spec.model ? { model: spec.model } : {}),
            ...(spec.profile ? { access: { profileRef: spec.profile } } : {}),
          }
        }
        if (!spec.harness) return `${noun} has neither \`harness\` nor \`spawnPreset\``
        return {
          adapter: spec.harness,
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.profile ? { access: { profileRef: spec.profile } } : {}),
        }
      }

      async function call(c: SeatCall): Promise<SeatReply> {
        if (closed || run.signal?.aborted) return { ok: false, class: "spawn", message: `${runName} cancelled` }
        const spec = c.spec
        const fields = await launchFields(spec)
        if (typeof fields === "string") return { ok: false, class: "spawn", message: fields }
        const violation = await seatOpenRouterViolation(spec, fields, deps.getAuthProfile, noun)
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
            return { ok: false, class: "spawn", message: `${runName} cancelled while waiting for a free slot on the access profile` }
          }
          if (profileRef) usedProfiles.add(profileRef)
          const deadline = c.timeoutMs ? Date.now() + c.timeoutMs : undefined
          const timeoutMs = () => (deadline ? Math.max(1, deadline - Date.now()) : 30 * 60_000)

          let state = states.get(c.seatId)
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
              await registry.enqueuePrompt(sessionId, prompt, { queue: true, steer: false, source: "daemon:conversation" })
            } catch (err) {
              return { ok: false, class: "spawn", message: `could not send the next turn: ${clip(err instanceof Error ? err.message : String(err))}` }
            }
          } else {
            if (state) {
              kill(state.sessionId)
              archive(state.sessionId)
            }
            let cwd: string
            try {
              cwd = await workdir(c)
            } catch (err) {
              return { ok: false, class: "spawn", message: `could not prepare the ${noun}'s working directory: ${clip(err instanceof Error ? err.message : String(err))}` }
            }
            const spawned = await spawnAgentSession(
              {
                ...deps.spawnDeps,
                registry,
                resolveAgentAdapter: deps.resolveAgentAdapter,
                // The workspace RULES.md is the operator's standing discipline
                // (and may hold personal facts); a seat, often a third-party
                // model, gets only the run's own instructions.
                resolveWorkspaceRules: async () => ({}),
              },
              {
                ...fields,
                cwd,
                prompt,
                label: `${runName}:${run.runId}:${c.seatId}`,
                role: "executor",
                origin: runName,
                posture: "read-only",
                // Leanest context the runtime allows: a seat needs neither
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
              return { ok: false, class: "spawn", message: `${noun} spawn failed (${spawned.code}): ${spawned.message}` }
            }
            sessionId = spawned.descriptor.id
            started.push(sessionId)
            state = { sessionId, reported: { usd: 0, tokensIn: 0, tokensOut: 0 } }
            states.set(c.seatId, state)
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
              return { ok: false, class: "timeout", message: "no answer in time", cost: turnCost(c.seatId, id) }
            }
            if (turnAbort.signal.aborted) return { ok: false, class: "spawn", message: "aborted" }
            if (res.event === "exited") {
              return { ok: false, class: "empty", message: `${noun} session exited before answering (status '${registry.get(id)?.status ?? res.status ?? "unknown"}')` }
            }
            if (res.event === "turn-end" && res.reason === "error") {
              cooldowns.note(profileRef, model, res.error)
              return { ok: false, class: "spawn", message: `${noun}'s turn ended with an error: ${clip(res.error ?? "no error text")}`, cost: turnCost(c.seatId, id) }
            }
            if (res.event === "turn-end" && res.empty) {
              return { ok: false, class: "empty", message: `${noun} produced an empty turn (commonly an auth failure or an invalid model id)`, cost: turnCost(c.seatId, id) }
            }
            const turn = await readSessionTurn(registry, id, deadline ?? Date.now() + 30_000, turnAbort.signal)
            const text = (turn ? turn.assistantText : cleanAgentLines(readLines(id).slice(baselineLines)).join("\n")).trim()
            const cost = turnCost(c.seatId, id)
            if (!text) return { ok: false, class: "empty", message: `${noun} answered nothing`, ...(cost ? { cost } : {}) }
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
