/**
 * Re-presentation of waits to the human (draft spec `follow-up/v1`, "Waits:
 * reaching the human again").
 *
 * A wait that stands for an approval and stays unanswered is presented again
 * on a host-configured calendar, in active hours only, with a cap on how many
 * reminders one human gets per day. Each reminder REPLACES the previous
 * presentation (the presenter closes it `superseded`), says how old the
 * request is and what it blocks, and keeps routing the answer to the judge of
 * the subject.
 *
 * Two answers are not decisions on the subject and come from the human only,
 * through the channel (`reach/answer.ts`): `snooze:<id>` re-dates the next
 * presentation, `drop` closes the wait `dropped` and CANCELS the approval
 * (never denies it). Nothing in this module is reachable from an agent-callable
 * surface.
 *
 * With `reengageAfter`, a wait nobody answered for that long is not presented
 * any more: its OWNER is told once, in one notice for all its silent waits, so
 * it can find out what is in the way instead of repeating the card. The notice
 * goes out in active hours and uses one of the human's daily reminders,
 * because it is expected to lead to a message to them.
 *
 * When the calendar is over the wait joins the review (listed, still open).
 * The host never closes a wait on its own, and no silence is an answer.
 *
 * Everything is configuration (`followups.represent` in the daemon config).
 * The defaults below are generic examples, not a recommendation: no published
 * evidence establishes an optimal cadence. The feature is off until the block
 * is present.
 */

import { parseIsoDurationMs } from "./duration.js"
import { isPermanentDeliveryError, type FollowupHost } from "./host.js"
import { normalizeAgentId, type FollowupLedger } from "./ledger.js"
import type { FollowUp } from "./types.js"

export interface SnoozeChoice {
  /** Option id suffix: the human's answer is `snooze:<id>`. */
  id: string
  /** ISO 8601 duration from the answer to the next presentation. */
  in: string
  /** What the button says. */
  label: string
}

export interface QuietHours {
  /** `HH:MM`, local to `timezone`. */
  start: string
  /** `HH:MM`, local to `timezone`. A window with `start` after `end` crosses
   *  midnight. */
  end: string
  /** IANA zone, e.g. `Europe/Paris`. */
  timezone: string
}

export interface RepresentConfig {
  /** Delays after the previous presentation, one per reminder. */
  steps: string[]
  /** Reminders (not first presentations) one human gets per local day. */
  maxPerDay: number
  quietHours?: QuietHours
  /** Discrete delays a human can pick. */
  snoozes: SnoozeChoice[]
  /** Snoozes per wait, after which the wait joins the review. */
  maxSnoozes: number
  /** Label of the `drop` button. */
  dropLabel: string
  /** Unanswered for this long (ISO 8601): the owner is told once and the wait
   *  is not presented again. Absent: off. */
  reengageAfter?: string
  /** What the owner of a silent wait is asked to do, instead of the default
   *  instructions. Operator text; the fixed rules are always added. */
  reengageNote?: string
  /** Per owning agent (operator label): its own delay, or `false` for off, and
   *  its own note. What is absent follows the general value. */
  reengageByAgent?: Record<string, ReengageOverride>
}

export interface ReengageOverride {
  after?: string | false
  note?: string
}

/** Longest `reengageNote`, in characters. */
export const REENGAGE_NOTE_MAX = 1000

/** Generic example values; every field is configurable. */
export const DEFAULT_REPRESENT_CONFIG: RepresentConfig = {
  steps: ["PT4H", "P1D", "P3D"],
  maxPerDay: 3,
  quietHours: { start: "22:00", end: "08:00", timezone: "UTC" },
  snoozes: [
    { id: "tomorrow", in: "P1D", label: "Later: tomorrow" },
    { id: "3d", in: "P3D", label: "Later: in 3 days" },
    { id: "1w", in: "P7D", label: "Later: in a week" },
  ],
  maxSnoozes: 3,
  dropLabel: "Drop it",
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const SNOOZE_ID = /^[a-z0-9][a-z0-9-]{0,15}$/

/** Read the `followups.represent` block. `undefined` when absent (feature
 *  off). Invalid fields are reported in `warnings` and fall back to the
 *  default, so a typo never silently disables the cap or the quiet hours. */
export function resolveRepresentConfig(raw: unknown): { config: RepresentConfig; warnings: string[] } | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined
  const warnings: string[] = []
  const src = (typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const cfg: RepresentConfig = structuredClone(DEFAULT_REPRESENT_CONFIG)

  if (src.steps !== undefined) {
    if (Array.isArray(src.steps) && src.steps.every(s => typeof s === "string" && parseIsoDurationMs(s) !== undefined)) {
      cfg.steps = src.steps as string[]
    } else warnings.push("followups.represent.steps: expected a list of ISO 8601 durations (P1D, PT4H); default kept")
  }
  if (src.maxPerDay !== undefined) {
    if (typeof src.maxPerDay === "number" && Number.isInteger(src.maxPerDay) && src.maxPerDay >= 0) cfg.maxPerDay = src.maxPerDay
    else warnings.push("followups.represent.maxPerDay: expected a non-negative integer; default kept")
  }
  if (src.maxSnoozes !== undefined) {
    if (typeof src.maxSnoozes === "number" && Number.isInteger(src.maxSnoozes) && src.maxSnoozes >= 0) cfg.maxSnoozes = src.maxSnoozes
    else warnings.push("followups.represent.maxSnoozes: expected a non-negative integer; default kept")
  }
  if (src.quietHours !== undefined) {
    const q = src.quietHours as Partial<QuietHours> | null
    if (q === null) {
      delete cfg.quietHours
    } else if (
      typeof q === "object" &&
      typeof q.start === "string" &&
      HHMM.test(q.start) &&
      typeof q.end === "string" &&
      HHMM.test(q.end) &&
      typeof q.timezone === "string" &&
      isValidZone(q.timezone)
    ) {
      cfg.quietHours = { start: q.start, end: q.end, timezone: q.timezone }
    } else warnings.push("followups.represent.quietHours: expected { start: \"HH:MM\", end: \"HH:MM\", timezone: <IANA zone> }; default kept")
  }
  if (src.snoozes !== undefined) {
    const list = src.snoozes
    const ok =
      Array.isArray(list) &&
      list.length > 0 &&
      new Set(list.map(s => (s as SnoozeChoice)?.id)).size === list.length &&
      list.every(s => {
        const c = s as Partial<SnoozeChoice> | null
        return (
          !!c &&
          typeof c.id === "string" &&
          SNOOZE_ID.test(c.id) &&
          typeof c.in === "string" &&
          parseIsoDurationMs(c.in) !== undefined &&
          typeof c.label === "string" &&
          c.label.trim() !== ""
        )
      })
    if (ok) cfg.snoozes = (list as SnoozeChoice[]).map(c => ({ id: c.id, in: c.in, label: c.label.trim() }))
    else warnings.push("followups.represent.snoozes: expected unique { id, in (ISO duration), label } entries; default kept")
  }
  if (src.dropLabel !== undefined) {
    if (typeof src.dropLabel === "string" && src.dropLabel.trim()) cfg.dropLabel = src.dropLabel.trim()
    else warnings.push("followups.represent.dropLabel: expected a non-empty string; default kept")
  }
  if (src.reengageAfter !== undefined) {
    if (typeof src.reengageAfter === "string" && parseIsoDurationMs(src.reengageAfter) !== undefined) cfg.reengageAfter = src.reengageAfter
    else warnings.push("followups.represent.reengageAfter: expected an ISO 8601 duration (P2D); the owner is not told about silent waits")
  }
  const note = (raw: unknown, path: string, kept: string): string | undefined => {
    if (raw === undefined) return undefined
    if (typeof raw === "string" && raw.trim() && raw.trim().length <= REENGAGE_NOTE_MAX) return raw.trim()
    warnings.push(`followups.represent.${path}: expected a non-empty text of at most ${REENGAGE_NOTE_MAX} characters; ${kept}`)
    return undefined
  }
  const generalNote = note(src.reengageNote, "reengageNote", "default instructions kept")
  if (generalNote) cfg.reengageNote = generalNote
  if (src.reengageByAgent !== undefined) {
    const byAgent = new Map<string, ReengageOverride>()
    if (typeof src.reengageByAgent !== "object" || src.reengageByAgent === null || Array.isArray(src.reengageByAgent)) {
      warnings.push('followups.represent.reengageByAgent: expected { "<agent label>": { after?, note? } }; ignored')
    } else {
      for (const [label, raw] of Object.entries(src.reengageByAgent)) {
        const id = normalizeAgentId(label)
        const path = `reengageByAgent["${label}"]`
        if (!id || byAgent.has(id) || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          warnings.push(`followups.represent.${path}: expected one { after?, note? } per agent label; ignored`)
          continue
        }
        const { after, note: rawNote } = raw as Record<string, unknown>
        const own: ReengageOverride = {}
        if (after === false || (typeof after === "string" && parseIsoDurationMs(after) !== undefined)) own.after = after
        else if (after !== undefined) warnings.push(`followups.represent.${path}.after: expected an ISO 8601 duration (P1D) or false; general value kept`)
        const ownNote = note(rawNote, `${path}.note`, "general value kept")
        if (ownNote) own.note = ownNote
        byAgent.set(id, own)
      }
    }
    if (byAgent.size > 0) cfg.reengageByAgent = Object.fromEntries(byAgent)
  }
  const off = Object.entries(cfg.reengageByAgent ?? {}).filter(([, o]) => o.after === false).map(([id]) => id)
  if (cfg.steps.length === 0 && cfg.reengageAfter && off.length > 0) {
    warnings.push(`followups.represent.steps is empty and reengageByAgent is off for ${off.join(", ")}: their unanswered waits are neither presented again nor sent back to them`)
  }
  if (cfg.steps.length === 0 && !cfg.reengageAfter) warnings.push("followups.represent.steps is empty: no reminder will ever be presented")
  if (cfg.maxPerDay === 0) warnings.push("followups.represent.maxPerDay is 0: no reminder will ever be presented")
  return { config: cfg, warnings }
}

function isValidZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// ── local time ───────────────────────────────────────────────────────────

interface Local {
  y: number
  m: number
  d: number
  h: number
  min: number
}

function localParts(ms: number, tz: string): Local {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(ms))
  const get = (t: string): number => Number(parts.find(p => p.type === t)?.value ?? 0)
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), min: get("minute") }
}

/** The UTC instant of a local wall-clock time (the earlier one in a
 *  repeated hour, the next valid one in a skipped hour). */
function zonedToUtc(l: Omit<Local, "h" | "min"> & { h: number; min: number }, tz: string): number {
  const wall = Date.UTC(l.y, l.m - 1, l.d, l.h, l.min)
  let guess = wall
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess, tz)
    const seen = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min)
    const next = guess + (wall - seen)
    if (next === guess) break
    guess = next
  }
  return guess
}

const addDay = (l: Pick<Local, "y" | "m" | "d">, n: number): Pick<Local, "y" | "m" | "d"> => {
  const t = new Date(Date.UTC(l.y, l.m - 1, l.d + n))
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}

const minutesOf = (hhmm: string): number => {
  const m = HHMM.exec(hhmm)!
  return Number(m[1]) * 60 + Number(m[2])
}

/** Calendar math for one configuration: quiet hours, days, push-out. */
export function createActiveClock(quiet: QuietHours | undefined) {
  const tz = quiet?.timezone ?? "UTC"
  const start = quiet ? minutesOf(quiet.start) : 0
  const end = quiet ? minutesOf(quiet.end) : 0

  const inQuiet = (ms: number): boolean => {
    if (!quiet || start === end) return false
    const p = localParts(ms, tz)
    const mins = p.h * 60 + p.min
    return start < end ? mins >= start && mins < end : mins >= start || mins < end
  }

  /** The first instant at or after `ms` outside the quiet window. */
  const pushOutOfQuiet = (ms: number): number => {
    if (!inQuiet(ms)) return ms
    const p = localParts(ms, tz)
    const endLocal = (day: Pick<Local, "y" | "m" | "d">): number =>
      zonedToUtc({ ...day, h: Math.floor(end / 60), min: end % 60 }, tz)
    const today = endLocal(p)
    return today > ms ? today : endLocal(addDay(p, 1))
  }

  const dayKey = (ms: number): string => {
    const p = localParts(ms, tz)
    return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`
  }

  const startOfNextDay = (ms: number): number => zonedToUtc({ ...addDay(localParts(ms, tz), 1), h: 0, min: 0 }, tz)

  return { inQuiet, pushOutOfQuiet, dayKey, startOfNextDay }
}

export type ActiveClock = ReturnType<typeof createActiveClock>

// ── the reminder text ────────────────────────────────────────────────────

/** "3 hours", "2 days": coarse on purpose. */
export function formatAge(ms: number): string {
  const hours = Math.floor(ms / 3_600_000)
  if (hours < 1) return "under an hour"
  if (hours < 48) return hours === 1 ? "1 hour" : `${hours} hours`
  return `${Math.floor(hours / 24)} days`
}

/** What the reminder says besides the request itself: the ordinal, the age
 *  and what it blocks. Never a byte-identical repeat. */
export function describeReminder(input: { ordinal: number; ageMs: number; owner?: string; blocks: number }): string {
  const blocking: string[] = []
  if (input.owner) blocking.push(`the agent ${input.owner} is waiting on this decision`)
  if (input.blocks > 0) blocking.push(`${input.blocks} open follow-up${input.blocks === 1 ? "" : "s"} depend${input.blocks === 1 ? "s" : ""} on it`)
  const blocks = blocking.length > 0 ? `It blocks: ${blocking.join("; ")}.` : "Nothing else is recorded as depending on it; it stays pending until you decide."
  return `Reminder ${input.ordinal - 1}. Asked ${formatAge(input.ageMs)} ago and still unanswered. ${blocks}`
}

// ── the engine ───────────────────────────────────────────────────────────

export interface RepresentRequest {
  wait: FollowUp
  approvalId: string
  /** Ordinal of the presentation to send (2 for the first reminder). */
  ordinal: number
  /** The reminder text (`describeReminder`). */
  reminder: string
}

/** `sent`: acknowledged by a channel. `skipped`: nothing to present (the
 *  subject is no longer pending). `failed`: no channel took it; retried. */
export type RepresentOutcome = "sent" | "skipped" | "failed"

export interface RepresentPresenter {
  present(req: RepresentRequest): Promise<RepresentOutcome>
}

export type SnoozeResult =
  | { ok: true; until: string; waitId: string; expiresBeforeSnooze: boolean }
  | { ok: false; reason: "unknown_option" | "not_found" | "not_open" | "snooze_limit" }

export type DropResult =
  | { ok: true; waitId: string }
  | { ok: false; reason: "not_found" | "not_open" | "apply_failed" }

export interface RepresentApprovals {
  get(id: string): { status: string } | undefined
  cancel(id: string, reason: string): Promise<unknown>
}

export interface RepresentationOptions {
  ledger: FollowupLedger
  config: RepresentConfig
  presenter: RepresentPresenter
  approvals: RepresentApprovals
  /** Wakes the owner of a silent wait (`reengageAfter`). Absent or inert: the
   *  calendar applies to every wait. */
  host?: FollowupHost
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** Wait before trying again after a failed or skipped presentation. */
  retryDelayMs?: number
  /** An owner notice sent this long after it could first go out is `late`. */
  lateGraceMs?: number
  /** Attempts to tell an owner before its waits join the review undelivered. */
  maxOwnerAttempts?: number
}

export interface Representation {
  start(): void
  stop(): void
  /** Present whatever is due now. Resolves when its presentations went out. */
  tick(): Promise<void>
  /** The human's `snooze:<id>` answer. Human-only: no tool calls this. */
  snooze(waitId: string, snoozeId: string): SnoozeResult
  /** The human's `drop` answer: closes the wait `dropped` and cancels the
   *  approval (never denies it). Human-only: no tool calls this. */
  drop(waitId: string): Promise<DropResult>
  /** Waits that left the calendar or whose subject expired, and that stay
   *  open, oldest first. */
  review(principal?: string): FollowUp[]
  /** The next instant this wait is presented again, or `undefined`. */
  nextPresentationAt(waitId: string): number | undefined
  /** Buttons the human is offered on a card of this wait right now. */
  optionsFor(waitId: string): { id: string; label: string }[]
}

const MAX_TIMER_MS = 2_147_000_000

export function createRepresentation(opts: RepresentationOptions): Representation {
  const { ledger, config, presenter, approvals } = opts
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>))
  const retryDelayMs = opts.retryDelayMs ?? 15 * 60_000
  const clock = createActiveClock(config.quietHours)
  const stepsMs = config.steps.map(s => parseIsoDurationMs(s)!)

  let handle: unknown
  let stopped = true
  let running: Promise<void> | undefined
  let rerun = false
  const maxOwnerAttempts = opts.maxOwnerAttempts ?? 5
  const lateGraceMs = opts.lateGraceMs ?? 2 * 60_000
  const canWake = opts.host !== undefined && !opts.host.inert
  const overrides = new Map(Object.entries(config.reengageByAgent ?? {}))
  /** This owner's silence delay: its own, else the general one. */
  const reengageMsOf = (owner: string): number | undefined => {
    const after = overrides.get(owner)?.after ?? config.reengageAfter
    return canWake && after ? parseIsoDurationMs(after) : undefined
  }
  /** Per wait id (presentations) or silent group key (owner notices). */
  const retryAfter = new Map<string, number>()
  let offChange: (() => void) | undefined

  const eligible = (f: FollowUp): boolean =>
    f.kind === "wait" &&
    f.state !== "closed" &&
    f.subject?.kind === "approval" &&
    !f.unanswered &&
    !(f.flags ?? []).includes("frozen") &&
    !f.represent?.review

  /** The instant this wait counts as silent, or `undefined` when its owner is
   *  not to be told: feature off, no owner, snoozed, already told, or the
   *  subject is gone. A wait whose calendar ended still qualifies. */
  const silentFrom = (f: FollowUp): number | undefined => {
    if (f.kind !== "wait" || f.state === "closed" || !f.owner || f.unanswered) return undefined
    if (f.subject?.kind !== "approval" && f.subject?.kind !== "question") return undefined
    if ((f.flags ?? []).includes("frozen")) return undefined
    const reengageMs = reengageMsOf(f.owner)
    if (reengageMs === undefined) return undefined
    const r = f.represent
    if (r?.reengagedAt || r?.snoozedUntil || r?.review?.reason === "owner-unreachable") return undefined
    return Date.parse(r?.awaitingSince ?? f.openedAt) + reengageMs
  }

  /** Messages already caused to this principal on the local day of `ms`:
   *  reminders, plus one per notice sent to an owner. */
  const relancesOnDay = (principal: string | undefined, ms: number): number => {
    const key = clock.dayKey(ms)
    let n = 0
    const notices = new Set<string>()
    for (const w of ledger.list({ kind: "wait", includeClosed: true })) {
      if (w.principal !== principal) continue
      for (const p of w.represent?.presentations ?? []) if (clock.dayKey(Date.parse(p.at)) === key) n++
      const told = w.represent?.reengagedAt
      if (told && clock.dayKey(Date.parse(told)) === key) notices.add(`${w.owner}@${told}`)
    }
    return n + notices.size
  }

  const lastPresentedMs = (f: FollowUp): number => {
    const last = f.represent?.presentations.at(-1)
    return Date.parse(last ? last.at : f.openedAt)
  }

  /** When the next presentation is due, before the active-hours and daily-cap
   *  adjustments. `undefined`: none (calendar over). */
  const baseDue = (f: FollowUp): number | undefined => {
    const r = f.represent
    if (r?.snoozedUntil) return Date.parse(r.snoozedUntil)
    const done = r?.stepsDone ?? 0
    if (done >= stepsMs.length) return undefined
    return lastPresentedMs(f) + stepsMs[done]!
  }

  /** The instant the next presentation can go out: not in quiet hours, and
   *  not past the daily cap. Never earlier than `from`. */
  const settle = (principal: string | undefined, base: number, from: number): number => {
    let t = clock.pushOutOfQuiet(Math.max(base, from))
    for (let i = 0; i < 14; i++) {
      if (config.maxPerDay > 0 && relancesOnDay(principal, t) < config.maxPerDay) return t
      if (config.maxPerDay <= 0) return Number.POSITIVE_INFINITY
      t = clock.pushOutOfQuiet(clock.startOfNextDay(t))
    }
    return t
  }

  const dueAt = (f: FollowUp, from: number): number | undefined => {
    if (!eligible(f)) return undefined
    const base = baseDue(f)
    if (base === undefined) return undefined
    const t = settle(f.principal, base, from)
    if (!Number.isFinite(t)) return undefined
    // Past its silence threshold the card is not sent again: the owner takes over.
    const silent = silentFrom(f)
    return silent !== undefined && t >= silent ? undefined : t
  }

  interface SilentGroup {
    key: string
    owner: string
    principal: string | undefined
    /** Waits past their threshold, oldest first. */
    waits: FollowUp[]
    /** When the notice may go out, and when it could have at the earliest. */
    at: number
    scheduledAt: number
    previousAt?: string
  }

  /** One group per owner and human. Their next notice goes out once the first
   *  wait is silent, and never sooner than that owner's delay after the last. */
  const silentGroups = (from: number): SilentGroup[] => {
    if (!canWake) return []
    const groups = new Map<string, { owner: string; principal: string | undefined; first: number; waits: FollowUp[]; previousAt?: string }>()
    const all = ledger.list({ kind: "wait", includeClosed: true })
    for (const f of all) {
      const silent = silentFrom(f)
      if (silent === undefined) continue
      const key = `${f.owner}\n${f.principal ?? ""}`
      const g = groups.get(key) ?? { owner: f.owner!, principal: f.principal, first: silent, waits: [] }
      g.first = Math.min(g.first, silent)
      if (silent <= from) g.waits.push(f)
      groups.set(key, g)
    }
    for (const f of all) {
      const g = groups.get(`${f.owner}\n${f.principal ?? ""}`)
      const told = f.represent?.reengagedAt
      if (g && told && (!g.previousAt || told > g.previousAt)) g.previousAt = told
    }
    return [...groups.entries()].map(([key, { first, ...g }]) => {
      const earliest = g.previousAt ? Math.max(first, Date.parse(g.previousAt) + (reengageMsOf(g.owner) ?? 0)) : first
      return { key, ...g, at: settle(g.principal, earliest, from), scheduledAt: settle(g.principal, earliest, earliest) }
    })
  }

  /** Tell each owner whose waits are silent, one notice each. */
  async function tellOwners(): Promise<void> {
    const ready = (g: SilentGroup): boolean => g.at <= now() && (retryAfter.get(g.key) ?? 0) <= now()
    for (const { key } of silentGroups(now()).filter(ready)) {
      if (stopped) return
      // Recomputed after every notice: the daily cap counts what just went out.
      const g = silentGroups(now()).find(x => x.key === key)
      if (!g || !ready(g)) continue
      // Reading a subject makes its engine expire an elapsed one.
      const live = g.waits.filter(f => f.subject!.kind !== "approval" || approvals.get(f.subject!.ref)?.status === "pending")
      if (live.length === 0) {
        retryAfter.set(key, now() + retryDelayMs)
        continue
      }
      const ids = live.map(f => f.id)
      const t = now()
      try {
        const host = opts.host!
        const target = await host.ensureAgentSession(g.owner)
        if (!target) {
          for (const id of ids) ledger.addFlag(id, "orphaned")
          throw new Error(`no live session carries the identity "${g.owner}" and none can be started`)
        }
        const silentNote = overrides.get(g.owner)?.note ?? config.reengageNote
        await host.deliverDueNotice(
          {
            owner: g.owner,
            // Held for active hours or the daily cap is not late; a host that
            // was down, or a retry, is.
            late: t - g.scheduledAt > lateGraceMs,
            generatedAt: new Date(t).toISOString(),
            items: live.map(f => {
              const dueMs = silentFrom(f) ?? t
              return { followup: f, reason: "silent", dueAt: new Date(dueMs).toISOString(), lateByMs: Math.max(0, t - dueMs) }
            }),
            alsoWaiting: ledger.list({ kind: "wait", owner: g.owner }).filter(f => f.principal === g.principal && !ids.includes(f.id)),
            ...(g.previousAt ? { previousSilentNoticeAt: g.previousAt } : {}),
            ...(silentNote ? { silentNote } : {}),
          },
          target,
        )
        retryAfter.delete(key)
        ledger.recordReengaged(ids)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const permanent = isPermanentDeliveryError(err)
        let most = 1
        for (const id of ids) {
          const attempts = ledger.recordDeliveryFailure(id, message, "silent")
          most = Math.max(most, attempts)
          if (!permanent && attempts < maxOwnerAttempts) continue
          if (permanent) ledger.addFlag(id, "orphaned")
          ledger.addFlag(id, "undelivered")
          ledger.markReview(id, "owner-unreachable")
        }
        retryAfter.set(key, now() + retryDelayMs * most)
      }
    }
  }

  const blocksOf = (waitId: string): number => {
    let n = 0
    for (const c of ledger.list({ kind: "commitment" })) if (c.due && "on" in c.due && c.due.on.id === waitId) n++
    return n
  }

  function arm(): void {
    if (stopped) return
    if (handle !== undefined) clearTimer(handle)
    handle = undefined
    // On every ledger change, so a closed wait's date is gone before a new one opens.
    pruneRetries()
    const t = now()
    let next = Number.POSITIVE_INFINITY
    for (const f of ledger.list({ kind: "wait" })) {
      const at = dueAt(f, t)
      if (at !== undefined) next = Math.min(next, Math.max(at, retryAfter.get(f.id) ?? 0))
    }
    for (const g of silentGroups(t)) next = Math.min(next, Math.max(g.at, retryAfter.get(g.key) ?? 0))
    if (!Number.isFinite(next)) return
    handle = setTimer(() => {
      handle = undefined
      void tick()
    }, Math.min(Math.max(next - t, 0), MAX_TIMER_MS))
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
  }

  /** Forget the retry dates of waits and owners that have nothing left to send. */
  const pruneRetries = (): void => {
    if (retryAfter.size === 0) return
    const live = new Set([...ledger.list({ kind: "wait" }).map(f => f.id), ...silentGroups(now()).map(g => g.key)])
    for (const key of [...retryAfter.keys()]) if (!live.has(key)) retryAfter.delete(key)
  }

  async function processOnce(): Promise<void> {
    await tellOwners()
    const t = now()
    const due = ledger
      .list({ kind: "wait" })
      .map(f => ({ f, at: dueAt(f, t) }))
      .filter((x): x is { f: FollowUp; at: number } => x.at !== undefined && x.at <= t && (retryAfter.get(x.f.id) ?? 0) <= t)
      .sort((a, b) => a.at - b.at || a.f.id.localeCompare(b.f.id))
    for (const { f } of due) {
      if (stopped) return
      // Recomputed after every send: the daily cap counts what just went out.
      const fresh = ledger.get(f.id)
      if (!fresh) continue
      const at = dueAt(fresh, now())
      if (at === undefined || at > now()) continue
      const approvalId = fresh.subject!.ref
      const viaSnooze = fresh.represent?.snoozedUntil !== undefined
      const ordinal = (fresh.represent?.ordinal ?? 1) + 1
      let outcome: RepresentOutcome
      try {
        outcome = await presenter.present({
          wait: fresh,
          approvalId,
          ordinal,
          reminder: describeReminder({
            ordinal,
            ageMs: Math.max(0, now() - Date.parse(fresh.openedAt)),
            ...(fresh.owner ? { owner: fresh.owner } : {}),
            blocks: blocksOf(fresh.id),
          }),
        })
      } catch {
        outcome = "failed"
      }
      if (outcome !== "sent") {
        retryAfter.set(fresh.id, now() + retryDelayMs)
        continue
      }
      retryAfter.delete(fresh.id)
      const after = ledger.recordRepresentation(fresh.id, viaSnooze ? "snooze" : "schedule")
      // Told once already: a later snooze never brings the calendar back.
      if (after?.represent?.reengagedAt) ledger.markReview(after.id, "reengaged")
      else if (after && !viaSnooze && silentFrom(after) === undefined && (after.represent?.stepsDone ?? 0) >= stepsMs.length) {
        ledger.markReview(after.id, "calendar-exhausted")
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return
    if (running) {
      rerun = true
      return running
    }
    running = (async () => {
      try {
        do {
          rerun = false
          await processOnce()
        } while (rerun && !stopped)
      } finally {
        running = undefined
        arm()
      }
    })()
    return running
  }

  const snooze: Representation["snooze"] = (waitId, snoozeId) => {
    const choice = config.snoozes.find(c => c.id === snoozeId)
    if (!choice) return { ok: false, reason: "unknown_option" }
    const wait = ledger.get(waitId)
    if (!wait || wait.kind !== "wait") return { ok: false, reason: "not_found" }
    if (wait.state === "closed") return { ok: false, reason: "not_open" }
    const until = now() + parseIsoDurationMs(choice.in)!
    const result = ledger.snoozeWait(waitId, new Date(until).toISOString(), config.maxSnoozes)
    if (!result.ok) return { ok: false, reason: result.reason }
    const expires = wait.subjectExpiresAt ? Date.parse(wait.subjectExpiresAt) : undefined
    return {
      ok: true,
      waitId,
      until: new Date(until).toISOString(),
      expiresBeforeSnooze: expires !== undefined && Number.isFinite(expires) && expires < until,
    }
  }

  const drop: Representation["drop"] = async waitId => {
    const wait = ledger.get(waitId)
    if (!wait || wait.kind !== "wait") return { ok: false, reason: "not_found" }
    if (wait.state === "closed") return { ok: false, reason: "not_open" }
    const approvalId = wait.subject?.kind === "approval" ? wait.subject.ref : undefined
    // Close first: cancelling the approval makes the projection close the
    // wait `withdrawn`, and the human's own answer is `dropped`.
    if (approvalId && approvals.get(approvalId)?.status !== "pending") return { ok: false, reason: "not_open" }
    if (!ledger.closeDropped(waitId, "dropped by the human; the approval is cancelled, not denied")) {
      return { ok: false, reason: "not_open" }
    }
    if (approvalId) {
      try {
        await approvals.cancel(approvalId, "dropped by the human")
      } catch {
        // Nothing was cancelled: the human is told it failed, so the wait is
        // not left closed. Reopened only if the approval is still pending.
        if (approvals.get(approvalId)?.status === "pending") ledger.reopenDropped(waitId)
        return { ok: false, reason: "apply_failed" }
      }
    }
    return { ok: true, waitId }
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      offChange = ledger.onChange(() => arm())
      arm()
      void tick()
    },
    stop() {
      stopped = true
      offChange?.()
      offChange = undefined
      if (handle !== undefined) clearTimer(handle)
      handle = undefined
    },
    tick,
    snooze,
    drop,
    review(principal) {
      return ledger
        .list({ kind: "wait", ...(principal !== undefined ? { principal } : {}) })
        .filter(f => f.represent?.review || (f.unanswered && !(Date.parse(f.represent?.snoozedUntil ?? "") > now())))
        .sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id))
    },
    nextPresentationAt(waitId) {
      const f = ledger.get(waitId)
      return f ? dueAt(f, now()) : undefined
    },
    optionsFor(waitId) {
      const f = ledger.get(waitId)
      if (!f || f.state === "closed") return []
      const snoozesLeft = (f.represent?.snoozes ?? 0) < config.maxSnoozes
      // A "later" that lands after the subject is gone would re-present a card that can no longer be answered: it is not
      // offered, so the human is never asked to put off a request that dies before the delay is over.
      const expires = f.subjectExpiresAt !== undefined ? Date.parse(f.subjectExpiresAt) : Number.NaN
      const fits = (iso: string): boolean =>
        !Number.isFinite(expires) || now() + (parseIsoDurationMs(iso) ?? 0) <= expires
      return [
        ...(snoozesLeft ? config.snoozes.filter(c => fits(c.in)).map(c => ({ id: `snooze:${c.id}`, label: c.label })) : []),
        { id: "drop", label: config.dropLabel },
      ]
    },
  }
}
