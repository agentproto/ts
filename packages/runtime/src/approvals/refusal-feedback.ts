/**
 * A refused approval that says why becomes a memory PROPOSAL (`memory.captureRefusals`, off by default): the reason would
 * otherwise stay on one record nobody reads again. A proposal is never in force until someone commits it (AIP-72).
 *
 * Only a refusal the daemon can prove is the owner's counts (`ApprovalsEngine.isOwnerDecision`): a delegate, a rule, a
 * cancel, an expiry, a decline and an unverified click (a daemon token alone) write nothing. The reason is the one on the
 * record, already masked and bounded (`refusalReason`): the raw text is never read here.
 *
 * The item is written where and how the requester's own `memory_write` would write it: its agent's store, its AIP-72
 * section 10 node scope, nothing at all for an agent with `memory.enabled: false`. Its content depends only on the record,
 * so writing it twice gives the same proposal. It runs after the decision, off `approval:decided`: a failure is a log line
 * and the refusal stands.
 */

import type { MemoryDocument, MemoryStore } from "@agentproto/memory"
import { loadConfig } from "../config/config.js"
import { defaultMemoryRoot, memoryStoreAt } from "../memory/stores.js"
import { callerScopes, memoryScopeOf, type SessionLookup } from "../permissions/caller-scope.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { ApprovalsEngine } from "./engine.js"
import { refusalReason } from "./refusal-reason.js"
import type { ApprovalRecord } from "./types.js"

export interface RefusalFeedbackOptions {
  sessionEvents: Pick<SessionEventBus, "on">
  approvals: Pick<ApprovalsEngine, "get" | "isOwnerDecision">
  sessions: {
    get(id: string): (NonNullable<ReturnType<SessionLookup["get"]>> & { meta?: Record<string, string> }) | undefined
  }
  storeAt?: (root: string) => MemoryStore
  log?: (message: string) => void
}

export interface RefusalFeedback {
  /** Resolves once every write started so far has ended. */
  idle(): Promise<void>
  dispose(): void
}

const TITLE_MAX = 200

function proposalOf(record: ApprovalRecord, reason: string, at: string, tags: string[]): MemoryDocument {
  // The title is the requester's text: masked like the reason.
  const about = refusalReason(record.title) ?? record.kind
  return {
    schema: "memory/v1",
    slug: `refusal-${record.id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`.slice(0, 96).replace(/-+$/, ""),
    kind: "feedback",
    type: "feedback",
    polarity: "dont",
    title: `Refused: ${about}`.slice(0, TITLE_MAX),
    updated_at: at,
    tags,
    provenance: { source: "approval-refusal", ref: record.id, quote: reason },
    body: reason,
  }
}

export function wireRefusalFeedback(opts: RefusalFeedbackOptions): RefusalFeedback {
  const storeAt = opts.storeAt ?? memoryStoreAt
  const log = opts.log ?? (message => console.warn(`[refusal-feedback] ${message}`))
  const running = new Set<Promise<void>>()

  async function propose(record: ApprovalRecord, reason: string, at: string): Promise<void> {
    if ((await loadConfig()).memory?.captureRefusals !== true) return
    const requester = "sessionId" in record.requestedBy ? record.requestedBy.sessionId : undefined
    const meta = requester === undefined ? undefined : opts.sessions.get(requester)?.meta
    // A session the request was only opened FOR (`originSessionId`, a claim) restricts, never picks a store or a tag:
    // its `memory.enabled: false` stops the write, and its node scope applies.
    const concerned = requester ?? record.originSessionId
    if (concerned !== undefined && opts.sessions.get(concerned)?.meta?.memory === "disabled") return
    const scope = memoryScopeOf(callerScopes.resolve(concerned, opts.sessions))
    // The agent the daemon bound at spawn (`meta.agentId`, the id `agent:` anchors match). Inside a node tree `global`
    // would widen the item to the whole tree: there the store's own default (the session's node) applies.
    const tags = meta?.agentId ? [`agent:${meta.agentId}`] : scope && scope.nodes.length > 0 ? [] : ["global"]
    await storeAt(meta?.memoryStoreRoot ?? defaultMemoryRoot()).write(proposalOf(record, reason, at, tags), {
      mode: "propose",
      ...(scope !== undefined ? { scope } : {}),
    })
  }

  const off = opts.sessionEvents.on("approval:decided", ev => {
    if (ev.decision !== "denied") return
    const record = opts.approvals.get(ev.approvalId)
    const decision = record?.decision
    if (!record || !decision?.reason || !opts.approvals.isOwnerDecision(decision.channel, decision.actorId)) return
    const task = propose(record, decision.reason, decision.decidedAt)
      .catch(err => log(`approval ${record.id}: no memory proposal written: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => void running.delete(task))
    running.add(task)
  })

  return {
    idle: async () => {
      await Promise.all(running)
    },
    dispose: off,
  }
}
