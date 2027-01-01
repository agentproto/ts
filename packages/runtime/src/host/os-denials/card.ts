/**
 * The owner's card for a macOS denial: one approval request of the reserved
 * kind `os-permission`, delivered by whatever surfaces the host has enabled
 * for approvals. Nothing here knows a channel or a vendor.
 *
 *  - The daemon writes the whole card from its own tables and the session id.
 *    A program or adapter name is printed only when a closed list holds it;
 *    otherwise a fixed label stands for a program.
 *  - The request is personal: only the owner, on a channel that verifies who
 *    answers, can decide it. Without such a channel no card is opened. The
 *    requester is the daemon, so no session can consume or cancel it as its own.
 *  - One card per (program, service), however many agents are blocked: the
 *    others are added to the sessions waiting on it.
 *  - Approve opens the matching System Settings pane and tells the waiting
 *    agents. Refuse tells them to find another way, and so does a card that
 *    lapses or is cancelled with no answer. Nothing grants anything.
 *  - Once answered, the same couple is not asked again for a day; refused
 *    twice, not for thirty days (`memory.ts`).
 *  - New cards are bounded: a few pending per session, a few a day for the
 *    whole host. Past that the agent is told, and nothing is sent.
 */

import type { ApprovalsEngine } from "../../approvals/engine.js"
import { newOperationId } from "../../approvals/request-intake/operation-id.js"
import { mintOsPermissionMark, OS_PERMISSION_KIND } from "../../approvals/os-permission-kind.js"
import { ApprovalError, type ApprovalRecord } from "../../approvals/types.js"
import { createSessionMessage, type SessionMessage } from "../../messaging/session-message.js"
import type { SessionEventBus } from "../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import type { DenialMemory } from "./memory.js"
import { SETTINGS_PANES } from "./settings-pane.js"
import { KNOWN_PROGRAMS } from "./triage.js"
import type { DenialCandidate } from "./watcher.js"

/** `asked`: the owner has the question. `approved` / `refused`: already answered. `capped`: too many cards. `none`: nobody was asked. */
export type OwnerAsk = "asked" | "approved" | "refused" | "capped" | "none"

export type OwnerCardApprovals = Pick<
  ApprovalsEngine,
  "openRequest" | "list" | "get" | "getPayload" | "consume" | "isOwnerDecision" | "putAdapterState" | "getAdapterState"
>

export interface OwnerCardDeps {
  approvals: OwnerCardApprovals
  sessionEvents: Pick<SessionEventBus, "on">
  registry: {
    get(id: string): SessionDescriptor | undefined
    sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
  }
  memory: DenialMemory
  openSettings: (url: string) => Promise<void>
  log: (line: string) => void
  now?: () => number
}

export interface OwnerCard {
  request(c: DenialCandidate): Promise<OwnerAsk>
  /** Resolves once the decisions received so far are carried out: for tests. */
  idle(): Promise<void>
  dispose(): void
}

interface CardPayload {
  service: string
  program: string
  /** Only for an unlisted program: the fingerprint of its path, so that one program's answer is never another's. */
  programKey?: string
}

const STATE_KEY = "os-permission"
const UNKNOWN_PROGRAM = "an unrecognised program"
const KNOWN_ADAPTERS: ReadonlySet<string> = new Set(["claude-code", "claude-sdk", "codex", "opencode", "hermes", "mistral-vibe", "gemini"])
const SESSION_ID_RE = /^sess_[a-z0-9]{1,16}$/
const ASK_AGAIN_MS = 24 * 3600_000
const MAX_WAITING = 100
export const MAX_PENDING_PER_SESSION = 3
export const MAX_CARDS_PER_DAY = 10

const shownProgram = (name: string): string => (KNOWN_PROGRAMS.has(name) ? name : UNKNOWN_PROGRAM)
const quoted = (program: string): string => (program === UNKNOWN_PROGRAM ? program : `"${program}"`)

/**
 * Who is blocked: the session id, checked against the form the daemon mints,
 * and the adapter when a closed list holds it. No label of any kind: which
 * callers can write one is wider than the owner.
 */
export function describeBlockedAgent(sessionId: string, get: (id: string) => SessionDescriptor | undefined): string {
  const id = SESSION_ID_RE.test(sessionId) ? `session ${sessionId}` : "an unidentified session"
  const adapter = get(sessionId)?.adapterSlug ?? ""
  return `${id}${KNOWN_ADAPTERS.has(adapter) ? ` (${adapter})` : ""}`
}

const payloadOf = (approvals: OwnerCardApprovals, id: string): CardPayload | undefined => {
  const p = approvals.getPayload(id) as Partial<CardPayload> | undefined
  if (typeof p?.service !== "string" || typeof p.program !== "string") return undefined
  return { service: p.service, program: p.program, ...(typeof p.programKey === "string" ? { programKey: p.programKey } : {}) }
}

const waitingOn = (approvals: OwnerCardApprovals, id: string): string[] => {
  const state = approvals.getAdapterState(id, STATE_KEY) as { sessions?: unknown } | undefined
  return Array.isArray(state?.sessions) ? state.sessions.filter((s): s is string => typeof s === "string") : []
}

export function createOwnerCard(deps: OwnerCardDeps): OwnerCard {
  const { approvals, registry, memory } = deps
  const now = deps.now ?? Date.now
  const running = new Set<Promise<void>>()
  let saidNoOwner = false
  let saidCappedAt = Number.NEGATIVE_INFINITY

  const keyOf = (p: CardPayload): string => memory.keyOf("owner-card", p.service, p.programKey ? `${p.program}\0${p.programKey}` : p.program)

  const addWaiting = (id: string, sessionId: string): void => {
    const sessions = waitingOn(approvals, id)
    if (sessions.includes(sessionId) || sessions.length >= MAX_WAITING) return
    approvals.putAdapterState(id, STATE_KEY, { sessions: [...sessions, sessionId] })
  }

  // No `await` between reading the table and opening: ten agents blocked at once get one card.
  const ask = (c: DenialCandidate): OwnerAsk => {
    const pane = Object.hasOwn(SETTINGS_PANES, c.service) ? SETTINGS_PANES[c.service] : undefined
    if (!pane) return "none"
    // The program the right would go to: that is the couple the owner answers about.
    const program = shownProgram(c.grantee ?? c.program)
    const couple: CardPayload = { service: c.service, program, ...(program === UNKNOWN_PROGRAM && c.granteeKey ? { programKey: c.granteeKey } : {}) }
    const cards = approvals.list().filter(r => r.kind === OS_PERMISSION_KIND)
    const same = cards
      .filter(r => {
        const p = payloadOf(approvals, r.id)
        return p?.service === couple.service && p.program === couple.program && p.programKey === couple.programKey
      })
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    const open = same.find(r => r.status === "pending")
    if (open) {
      addWaiting(open.id, c.sessionId)
      return "asked"
    }
    if (memory.isMuted(keyOf(couple))) return "refused"
    const last: ApprovalRecord | undefined = same.at(-1)
    if (last && now() - Date.parse(last.decision?.decidedAt ?? last.requestedAt) < ASK_AGAIN_MS) {
      if (last.status === "denied") return "refused"
      return last.status === "approved" || last.status === "consumed" ? "approved" : "none"
    }
    // Counted on the approval records themselves, so a restart does not reset either bound.
    if (
      cards.filter(r => r.status === "pending" && r.originSessionId === c.sessionId).length >= MAX_PENDING_PER_SESSION ||
      cards.filter(r => now() - Date.parse(r.requestedAt) < ASK_AGAIN_MS).length >= MAX_CARDS_PER_DAY
    ) {
      if (now() - saidCappedAt >= ASK_AGAIN_MS) {
        saidCappedAt = now()
        deps.log(`[os-denials] no card: the bound of ${MAX_PENDING_PER_SESSION} pending per session or ${MAX_CARDS_PER_DAY} a day is reached`)
      }
      return "capped"
    }
    const who = describeBlockedAgent(c.sessionId, id => registry.get(id))
    try {
      const { record } = approvals.openRequest(
        {
          kind: OS_PERMISSION_KIND,
          osPermissionMark: mintOsPermissionMark(),
          facts: {
            attested: true,
            source: { type: "host", id: "os-denials", verified: true },
            category: "authority",
            control: "host",
            reason: "service-request",
          },
          intake: { operationId: newOperationId(), personal: true },
          originSessionId: c.sessionId,
          title: `An agent is blocked by this Mac: ${c.serviceInfo.label}`,
          preview: {
            summary: [
              `Who: ${who}`,
              `Blocked: macOS refused "${c.serviceInfo.label}" to ${quoted(shownProgram(c.program))}.`,
              couple.program === UNKNOWN_PROGRAM
                ? `To allow it: on the Mac, Privacy & Security > ${pane.name}. This daemon does not recognise the program: check on the Mac what it is before switching anything on.`
                : `To allow it: on the Mac, Privacy & Security > ${pane.name}, switch on "${couple.program}". That covers every agent running under it.`,
              "Approve only opens that pane on the Mac, nothing is granted from here. Refuse: the agent finds another way.",
            ].join("\n"),
          },
          payload: couple,
        },
        { operator: true },
      )
      addWaiting(record.id, c.sessionId)
      return "asked"
    } catch (err) {
      if (err instanceof ApprovalError && err.code === "owner_unknown") {
        if (!saidNoOwner) deps.log(`[os-denials] no card: ${err.message}`)
        saidNoOwner = true
        return "none"
      }
      throw err
    }
  }

  const tell = async (sessions: readonly string[], text: string): Promise<void> => {
    await Promise.all(
      sessions.map(to => {
        const msg = createSessionMessage({ to, from: { relation: "system" }, text, kind: "notice", urgency: "next-turn" })
        // A session that ended has nobody to tell.
        return registry.sendMessage(msg, { source: "os-denials", origin: "os-denials" }).catch(() => {})
      }),
    )
  }

  const carryOut = async (id: string): Promise<void> => {
    const record = approvals.get(id)
    if (!record || record.kind !== OS_PERMISSION_KIND) return
    const couple = payloadOf(approvals, id)
    const pane = couple && Object.hasOwn(SETTINGS_PANES, couple.service) ? SETTINGS_PANES[couple.service] : undefined
    if (!couple || !pane) return
    const what = `"${pane.name}" for ${quoted(couple.program)}`
    const sessions = waitingOn(approvals, id)
    if (record.status === "expired" || record.status === "cancelled") {
      await tell(sessions, `The request to the owner about macOS access (${what}) ended with no answer. Nothing was granted. Take another way that does not need it, or stop cleanly and say what you were not able to do.`)
      return
    }
    const decision = record.decision
    // The request is personal, so nothing else can have decided it. Read again here: this is where the host acts.
    if (!decision || !approvals.isOwnerDecision(decision.channel, decision.actorId)) return
    if (record.status === "denied") {
      memory.recordRefusal(keyOf(couple))
      await tell(sessions, `The owner refused macOS access (${what}). Take another way that does not need it, or stop cleanly and say what you were not able to do.`)
      return
    }
    if (record.status !== "approved") return
    // Refuses a payload that drifted from what was approved, and spends the approval: one yes, one opening.
    approvals.consume(id, { operator: true }, couple)
    let opened = true
    try {
      await deps.openSettings(pane.url)
    } catch (err) {
      opened = false
      deps.log(`[os-denials] could not open System Settings: ${err instanceof Error ? err.message : String(err)}`)
    }
    await tell(
      sessions,
      [
        opened
          ? `The owner approved: System Settings was opened on the Mac for ${what}.`
          : `The owner approved ${what}, but System Settings could not be opened on the Mac.`,
        "This grants nothing by itself: only the switch turned on at the Mac does. Carry on with other work and try once more later; if it still fails, take another way.",
      ].join(" "),
    )
  }

  const onEnded = (ev: { approvalId: string }): void => {
    const task = carryOut(ev.approvalId)
      .catch(err => deps.log(`[os-denials] ${ev.approvalId}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => void running.delete(task))
    running.add(task)
  }
  const offs = [
    deps.sessionEvents.on("approval:decided", onEnded),
    deps.sessionEvents.on("approval:expired", onEnded),
    deps.sessionEvents.on("approval:cancelled", onEnded),
  ]

  return {
    request: async c => ask(c),
    idle: async () => {
      while (running.size > 0) await Promise.all([...running])
    },
    dispose: () => offs.forEach(off => off()),
  }
}
