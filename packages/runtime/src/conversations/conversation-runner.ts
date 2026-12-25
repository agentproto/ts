/**
 * Conversation runner — the daemon-side owner of conversations. One singleton
 * per daemon, shared by the `conversation_*` MCP tools (the `JuryRunner` of the
 * conversation primitive, `@agentproto/conversation`).
 *
 * A conversation is the pure `turns` core with:
 *   - a participant port that starts each participant as a SEAT, a child
 *     session of the daemon (`conversation-seat-host.ts`);
 *   - the daemon's file journal (`createFileJournal`, the one the jury uses),
 *     appended as each reply enters the thread, so a run resumes from it;
 *   - two ways in: in one go (`start`: the conversation runs to a stop reason)
 *     and step by step (`open` then `turn` / `close`: the caller decides after
 *     every reply).
 *
 * State, per conversation, in `<stateDir>/<conversationId>/`:
 *   run.json      request, status, timestamps, report (when finished)
 *   journal.jsonl one conversation turn per line (the AIP-48 `Turn` shape)
 *
 * A daemon restart leaves `run.json` at `running` or `open`;
 * `recoverInterrupted()` marks those `interrupted`. `start({ resume })` and
 * `open({ resume })` continue one from its journal, in fresh sessions.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ConversationError,
  ConversationRequestSchema,
  createConversation,
  runTurns,
  type Conversation,
  type ConversationReport,
  type ConversationRequest,
  type FloorRule,
  type JournalPort,
  type ParticipantCall,
  type ParticipantPort,
  type ParticipantReply,
} from "@agentproto/conversation"
import { appOfCaller } from "../apps/session-refusals/refusal.js"
import type { SeatHost } from "./conversation-seat-host.js"
import { createFileJournal } from "../orchestration/jury-runner.js"

export const defaultConversationStateDir = (): string =>
  join(agentprotoHome(), "conversations")

export type ConversationRunStatus = "running" | "open" | "done" | "failed" | "cancelled" | "interrupted"

/** A named floor rule (CONTRACT.md section 5.2). */
export type NamedFloorRule = "least-spoken" | "round-robin" | { moderator: string }

export interface ConversationRun {
  conversationId: string
  mode: "run" | "step"
  status: ConversationRunStatus
  startedAt: string
  finishedAt?: string
  batchId?: string
  /** The app whose session started it (or resumed it last). */
  appId?: string
  request: ConversationRequest
  floor?: NamedFloorRule
  /** The effective spending ceiling (after the batch ceiling). */
  maxSpendUsd?: number
  /** Metered spend so far (USD), refreshed as replies are journaled. */
  spentUsd: number
  /** Session ids launched so far (live view while running). */
  sessionIds: string[]
  /** Replies in the thread so far. */
  turnsCompleted: number
  journalPath: string
  report?: ConversationReport
  error?: string
  resumed?: boolean
  /** Free text given to `conversation_close`. */
  closeReason?: string
}

export interface StartConversationInput {
  request?: ConversationRequest
  /** Continue an interrupted, cancelled, failed or stopped conversation from its journal. */
  resume?: string
  /** Named rule for `order: "floor"` in one-go mode (default `least-spoken`). */
  floor?: NamedFloorRule
  /** Spending ceiling, USD. On `resume` it replaces the one the run was first granted. */
  maxSpendUsd?: number
  /** Host-side ceiling for the whole `batchId`, USD (metered billing). */
  batchMaxSpendUsd?: number
  /** Step by step: most `revise` calls per turn (default 3). */
  maxRevisionsPerTurn?: number
  parentSessionId?: string
}

export interface ConversationRunnerDeps {
  stateDir?: string
  host: SeatHost
  now?: () => number
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The named floor rules. `moderator`: the moderator speaks, names the next speaker with a
 *  line `NEXT: <id>`, that participant speaks, and the moderator takes the floor again; a
 *  moderator reply that names nobody valid closes the conversation (`floor-closed`). */
export function createFloorRule(spec: NamedFloorRule): FloorRule {
  if (spec === "round-robin") {
    return ({ active, last }) => {
      if (active.length === 0) return null
      const at = last === undefined ? -1 : active.indexOf(last)
      return active[(at + 1) % active.length] ?? null
    }
  }
  if (typeof spec === "object") {
    const moderator = spec.moderator
    return ({ thread, active, last }) => {
      if (!active.includes(moderator)) return null
      if (last !== moderator) return moderator
      const said = thread[thread.length - 1]?.content ?? ""
      const named = /^\s*NEXT:\s*(\S+)\s*$/im.exec(said)?.[1]
      return named && named !== moderator && active.includes(named) ? named : null
    }
  }
  return ({ active, spoken }) => {
    let best: string | null = null
    for (const id of active) if (best === null || (spoken[id] ?? 0) < (spoken[best] ?? 0)) best = id
    return best
  }
}

/** Seat host → participant port. */
function seatParticipantPort(port: ReturnType<SeatHost["forRun"]>): ParticipantPort {
  return {
    async call(c: ParticipantCall): Promise<ParticipantReply> {
      return port.call({
        seatId: c.participantId,
        spec: c.spec,
        prompt: c.prompt,
        context: c.context,
        freshSession: c.freshSession,
        package: {
          instructions: c.spec.instructions,
          context: c.spec.context,
          ...(c.spec.files ? { files: c.spec.files } : {}),
        },
        ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
        ...(c.signal ? { signal: c.signal } : {}),
      })
    },
  }
}

export type TurnAction = "propose" | "accept" | "replace" | "withdraw" | "revise" | "say" | "hold" | "release"

export interface ConversationTurnInput {
  conversationId: string
  action?: TurnAction
  speaker?: string
  proposalId?: string
  content?: string
  /** For `revise`: what the participant should change in its proposed reply. */
  instruction?: string
}

export interface ConversationRunner {
  /** In one go. */
  start(input: StartConversationInput): Promise<ConversationRun>
  /** Step by step: open a conversation the caller drives. */
  open(input: StartConversationInput): Promise<ConversationRun>
  turn(input: ConversationTurnInput): Promise<Record<string, unknown>>
  /** Live state of an open step-by-step conversation (undefined when not open). */
  state(conversationId: string): ReturnType<Conversation["state"]> | undefined
  /** Close a step-by-step conversation (or stop a one-go one) and return its report. */
  close(conversationId: string, reason?: string): Promise<ConversationRun>
  get(conversationId: string): Promise<ConversationRun | undefined>
  list(): Promise<ConversationRun[]>
  /** Resolves when a one-go run settles (immediately for a settled or unknown id). */
  wait(conversationId: string): Promise<ConversationRun | undefined>
  cancel(conversationId: string): Promise<ConversationRun | undefined>
  /** Mark runs a previous daemon left `running` or `open` as `interrupted`. */
  recoverInterrupted(): Promise<string[]>
}

type Live = {
  run: ConversationRun
  done?: Promise<void>
  abort: AbortController
  conversation?: Conversation
  port: ReturnType<SeatHost["forRun"]>
}

export function createConversationRunner(deps: ConversationRunnerDeps): ConversationRunner {
  const stateDir = deps.stateDir ?? defaultConversationStateDir()
  const live = new Map<string, Live>()
  const batchCaps = new Map<string, number>()

  const dirOf = (id: string) => join(stateDir, id)
  const runFile = (id: string) => join(dirOf(id), "run.json")

  async function persist(run: ConversationRun): Promise<void> {
    await mkdir(dirOf(run.conversationId), { recursive: true })
    const tmp = `${runFile(run.conversationId)}.tmp`
    await writeFile(tmp, JSON.stringify(run, null, 2), "utf8")
    await rename(tmp, runFile(run.conversationId))
  }

  async function load(id: string): Promise<ConversationRun | undefined> {
    // `.` and `..` match the character class but name the state directory or its parent.
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..") return undefined
    try {
      return JSON.parse(await readFile(runFile(id), "utf8")) as ConversationRun
    } catch {
      return undefined
    }
  }

  async function listRuns(): Promise<ConversationRun[]> {
    let names: string[] = []
    try {
      names = await readdir(stateDir)
    } catch {
      // no state yet
    }
    const runs = await Promise.all(names.map((n) => load(n)))
    const merged = runs.filter((r): r is ConversationRun => r !== undefined).map((r) => live.get(r.conversationId)?.run ?? r)
    for (const { run } of live.values()) if (!merged.some((r) => r.conversationId === run.conversationId)) merged.push(run)
    return merged.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  async function batchSpent(batchId: string, except: string): Promise<number> {
    let spent = 0
    for (const run of await listRuns()) {
      if (run.batchId === batchId && run.conversationId !== except) spent += run.report?.cost.total.usd ?? run.spentUsd ?? 0
    }
    return spent
  }

  /** Common start of both modes: validate, resolve the ceilings, prepare the journal and the seat port. */
  async function prepare(input: StartConversationInput, mode: "run" | "step") {
    let conversationId: string
    let request: ConversationRequest
    let resumed = false
    let priorCap: number | undefined
    let floor = input.floor
    if (input.resume) {
      conversationId = input.resume
      if (live.has(conversationId)) throw new ConversationError("not-resumable", `conversation ${conversationId} is still running`)
      const prior = await load(conversationId)
      if (!prior) throw new ConversationError("unknown-conversation", `no conversation ${conversationId} to resume (state: ${stateDir})`)
      // A resume may raise the stop rules; everything else is the original request (the journal enforces it).
      request = input.request ? { ...prior.request, stop: input.request.stop } : prior.request
      floor ??= prior.floor
      priorCap = prior.maxSpendUsd
      resumed = true
    } else {
      if (!input.request) throw new ConversationError("invalid-request", "a request is needed (or `resume`)")
      conversationId = `conv-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`
      request = mode === "step" && input.request.order === undefined ? { ...input.request, order: "floor" } : input.request
    }
    const parsed = ConversationRequestSchema.safeParse(request)
    if (!parsed.success) {
      throw new ConversationError(
        "invalid-request",
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      )
    }
    if (mode === "run" && parsed.data.order === "floor") floor ??= "least-spoken"
    // Refuse before anything is created or sent: a private subject, a participant outside `allowExposure`.
    if (parsed.data.subject.sensitivity === "private" && !parsed.data.partial) {
      const refused = parsed.data.participants.filter((p) => !parsed.data.allowExposure.includes(p.exposure))
      if (refused.length > 0) {
        throw new ConversationError(
          "policy-refused",
          `a private subject may not be sent to: ${refused.map((p) => `${p.id} (${p.exposure})`).join(", ")}`,
        )
      }
    }
    const batchId = parsed.data.batchId

    let maxSpendUsd = input.maxSpendUsd ?? parsed.data.stop.maxSpendUsd
    if (batchId) {
      const cap = Math.min(...[input.batchMaxSpendUsd, batchCaps.get(batchId)].filter((v): v is number => v !== undefined), Number.POSITIVE_INFINITY)
      if (Number.isFinite(cap)) {
        batchCaps.set(batchId, cap)
        const left = cap - (await batchSpent(batchId, conversationId))
        if (left <= 0) throw new ConversationError("invalid-request", `batch "${batchId}" has reached its spending ceiling (${cap} USD)`)
        maxSpendUsd = maxSpendUsd === undefined ? left : Math.min(maxSpendUsd, left)
      }
    }
    if (resumed && input.maxSpendUsd === undefined) {
      maxSpendUsd = maxSpendUsd !== undefined && priorCap !== undefined ? Math.min(maxSpendUsd, priorCap) : (maxSpendUsd ?? priorCap)
    }
    const effective: ConversationRequest = {
      ...request,
      stop: { ...request.stop, ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}) },
    }

    await mkdir(dirOf(conversationId), { recursive: true })
    const journalPath = join(dirOf(conversationId), "journal.jsonl")
    const journal = await createFileJournal(journalPath)
    const run: ConversationRun = {
      conversationId,
      mode,
      status: mode === "run" ? "running" : "open",
      startedAt: new Date().toISOString(),
      ...(batchId ? { batchId } : {}),
      ...appOfCaller(input.parentSessionId),
      request,
      ...(floor ? { floor } : {}),
      ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
      sessionIds: [],
      spentUsd: 0,
      turnsCompleted: 0,
      journalPath,
      ...(resumed ? { resumed: true } : {}),
    }
    const countJournal = () => {
      run.turnsCompleted = journal.turns.filter((t) => t.meta?.kind === "reply").length
      run.spentUsd = journal.turns.reduce((sum, t) => sum + ((t.meta?.cost as { usd?: number } | undefined)?.usd ?? 0), 0)
    }
    countJournal()
    await persist(run)

    const abort = new AbortController()
    const seatPort = deps.host.forRun({
      runId: conversationId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      signal: abort.signal,
      mode: "seat",
    })
    const watched: JournalPort = {
      kind: journal.kind,
      ...(journal.location ? { location: journal.location } : {}),
      read: (since) => journal.read(since),
      async append(turn) {
        const t = await journal.append(turn)
        countJournal()
        run.sessionIds = seatPort.sessionIds()
        await persist(run).catch(() => undefined)
        return t
      },
    }
    return { run, effective, floor, watched, abort, seatPort, resumed }
  }

  async function start(input: StartConversationInput): Promise<ConversationRun> {
    const { run, effective, floor, watched, abort, seatPort } = await prepare(input, "run")
    const entry: Live = { run, abort, port: seatPort }
    const done = (async () => {
      try {
        const report = await runTurns(effective, {
          port: seatParticipantPort(seatPort),
          journal: watched,
          ...(floor ? { floor: createFloorRule(floor) } : {}),
          signal: abort.signal,
        })
        run.report = report
        run.sessionIds = seatPort.sessionIds()
        run.status = abort.signal.aborted ? "cancelled" : report.status === "interrupted" ? "interrupted" : "done"
      } catch (err) {
        run.status = abort.signal.aborted ? "cancelled" : "failed"
        run.error = errMessage(err)
      } finally {
        run.finishedAt = new Date().toISOString()
        await seatPort.close().catch(() => undefined)
        live.delete(run.conversationId)
        await persist(run).catch(() => undefined)
      }
    })()
    entry.done = done
    live.set(run.conversationId, entry)
    return run
  }

  async function open(input: StartConversationInput): Promise<ConversationRun> {
    const { run, effective, watched, abort, seatPort } = await prepare(input, "step")
    let conversation: Conversation
    try {
      conversation = await createConversation(effective, {
        port: seatParticipantPort(seatPort),
        journal: watched,
        signal: abort.signal,
        ...(input.maxRevisionsPerTurn !== undefined ? { maxRevisionsPerTurn: input.maxRevisionsPerTurn } : {}),
      })
    } catch (err) {
      await seatPort.close().catch(() => undefined)
      run.status = "failed"
      run.error = errMessage(err)
      run.finishedAt = new Date().toISOString()
      await persist(run).catch(() => undefined)
      throw err
    }
    live.set(run.conversationId, { run, abort, conversation, port: seatPort })
    await persist(run).catch(() => undefined)
    return run
  }

  function liveStep(id: string): Live & { conversation: Conversation } {
    const entry = live.get(id)
    if (!entry || !entry.conversation) throw new ConversationError("unknown-conversation", `no open conversation ${id}`)
    return entry as Live & { conversation: Conversation }
  }

  async function turn(input: ConversationTurnInput): Promise<Record<string, unknown>> {
    const entry = liveStep(input.conversationId)
    const conv = entry.conversation
    const action: TurnAction = input.action ?? "propose"
    const need = (v: string | undefined, name: string): string => {
      if (v === undefined) throw new ConversationError("invalid-request", `\`${name}\` is required for action ${action}`)
      return v
    }
    let result: Record<string, unknown> = {}
    switch (action) {
      case "propose": {
        const out = await conv.propose(input.speaker)
        result =
          out.kind === "proposal"
            ? {
                proposal: {
                  proposalId: out.proposalId,
                  speaker: out.speaker,
                  seq: out.seq,
                  content: out.content,
                  ...(out.cost ? { cost: out.cost } : {}),
                  ...(out.sessionId ? { sessionId: out.sessionId } : {}),
                },
                pending: true,
              }
            : { dropped: { participantId: out.participantId, class: out.class, ...(out.message ? { message: out.message } : {}) } }
        break
      }
      case "accept": {
        const r = await conv.accept(need(input.proposalId, "proposalId"))
        result = { seq: r.seq }
        break
      }
      case "replace": {
        const r = await conv.replace(need(input.proposalId, "proposalId"), need(input.content, "content"))
        result = { seq: r.seq }
        break
      }
      case "revise": {
        const out = await conv.revise(need(input.proposalId, "proposalId"), need(input.instruction, "instruction"))
        result = {
          proposal: {
            proposalId: out.proposalId,
            speaker: out.speaker,
            seq: out.seq,
            content: out.content,
            ...(out.cost ? { cost: out.cost } : {}),
            ...(out.sessionId ? { sessionId: out.sessionId } : {}),
          },
          pending: true,
        }
        break
      }
      case "withdraw":
        await conv.withdraw(need(input.proposalId, "proposalId"))
        break
      case "say": {
        const r = await conv.say(need(input.speaker, "speaker"), need(input.content, "content"))
        result = { seq: r.seq }
        break
      }
      case "hold":
        await conv.hold(need(input.speaker, "speaker"))
        break
      case "release":
        await conv.release(need(input.speaker, "speaker"))
        break
    }
    const state = conv.state()
    entry.run.sessionIds = entry.port.sessionIds()
    await persist(entry.run).catch(() => undefined)
    return {
      conversationId: input.conversationId,
      ...result,
      status: state.status === "stopped" ? "stopped" : "open",
      ...(state.stopReason ? { stopReason: state.stopReason } : {}),
      spentUsd: state.spentUsd,
      turnsByParticipant: state.turnsByParticipant,
      held: state.held,
      thread: state.thread.slice(-20),
    }
  }

  async function finishStep(entry: Live & { conversation: Conversation }, status: ConversationRunStatus): Promise<ConversationRun> {
    const { run } = entry
    try {
      run.report = await entry.conversation.close()
      run.status = status === "interrupted" ? "interrupted" : status
    } catch (err) {
      run.status = "failed"
      run.error = errMessage(err)
    } finally {
      run.finishedAt = new Date().toISOString()
      run.sessionIds = entry.port.sessionIds()
      await entry.port.close().catch(() => undefined)
      live.delete(run.conversationId)
      await persist(run).catch(() => undefined)
    }
    return run
  }

  return {
    start,
    open,
    turn,
    state: (id) => live.get(id)?.conversation?.state(),
    async close(id, reason) {
      const entry = live.get(id)
      if (entry && reason) entry.run.closeReason = reason
      if (entry?.conversation) return finishStep(entry as Live & { conversation: Conversation }, "done")
      if (entry) {
        entry.abort.abort()
        await entry.done
        return entry.run
      }
      const run = await load(id)
      if (!run) throw new ConversationError("unknown-conversation", `conversation '${id}' not found`)
      return run
    },
    async get(id) {
      return live.get(id)?.run ?? (await load(id))
    },
    list: listRuns,
    async wait(id) {
      const entry = live.get(id)
      if (entry?.done) await entry.done
      return live.get(id)?.run ?? (await load(id))
    },
    async cancel(id) {
      const entry = live.get(id)
      if (!entry) return load(id)
      entry.abort.abort()
      if (entry.conversation) {
        // A step-by-step conversation is left resumable.
        entry.run.status = "cancelled"
        return finishStep(entry as Live & { conversation: Conversation }, "cancelled")
      }
      await entry.done
      return entry.run
    },
    async recoverInterrupted() {
      const marked: string[] = []
      for (const run of await listRuns()) {
        if ((run.status !== "running" && run.status !== "open") || live.has(run.conversationId)) continue
        run.status = "interrupted"
        run.finishedAt = new Date().toISOString()
        run.error = "the daemon stopped while this conversation was running; resume it with `resume`"
        await persist(run).catch(() => undefined)
        marked.push(run.conversationId)
      }
      return marked
    },
  }
}
