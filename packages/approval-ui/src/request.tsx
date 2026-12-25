/**
 * One request, one component, everywhere: `variant="card"` in a list or a
 * dock, `variant="page"` for the full reading page ("View", which is also the
 * messenger mini-app page). The package decides nothing and reaches nothing:
 * the app passes `onDecide` and, when it has them, `onRefresh` and extra
 * actions. A button exists only for an action the app gave.
 *
 * Decision rules, from the pages this replaces:
 *  - one decision at a time: a second click while one is in flight, or after
 *    one was sent, sends nothing;
 *  - a refusal is one generic message, never the reason;
 *  - the optional deny reason is plain text: never HTML, never logged, never sent with an approve;
 *  - "decided elsewhere" asks the app to refresh, it never retries;
 *  - a failure that can be retried unlocks the buttons and says so;
 *  - the package never re-reads a one-time ticket: it holds none.
 */

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"

import { COMPACT, describePreview, FULL } from "./preview-model.js"
import { PreviewDetails } from "./preview-view.js"
import { label, type Labels, type LabelKey } from "./labels.js"
import { Facts, OriginBadge, SafeText, TypeBadge, When } from "./parts.js"
import { cleanText } from "./text.js"
import { DENY_REASON_MAX, type ApprovalDecision, type ApprovalExtraAction, type ApprovalItem, type DecideOptions, type DecideResult } from "./types.js"

export interface ApprovalRequestProps {
  approval: ApprovalItem
  variant?: "card" | "page"
  labels?: Labels
  /** Locale of the dates (`fr`, `en-GB`...). Defaults to the browser's. */
  locale?: string
  /** Send one decision. Without it there is no button. Never called twice for one click run. */
  onDecide?: (approval: ApprovalItem, decision: ApprovalDecision, options?: DecideOptions) => Promise<DecideResult>
  /**
   * Offer an optional "reason" field next to the buttons. Its text goes to `onDecide` as
   * `{ reason }`, only for a deny and only when it is not empty. Off by default.
   */
  denyReason?: boolean
  /** Asked after "decided elsewhere", so the app reads the request again. */
  onRefresh?: () => void | Promise<void>
  /** Card: the "View" button. Without it there is no such button. */
  onOpen?: (approval: ApprovalItem) => void
  /** Page: the close control, and the Escape key. */
  onClose?: () => void
  /** Actions only the app can offer (for example a rule). One button each. */
  extraActions?: readonly ApprovalExtraAction[]
  /** Heading level of the title (cards in a list use 3). */
  headingLevel?: 1 | 2 | 3 | 4
}

type Phase =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  | { kind: "error"; message: LabelKey; locked: boolean }

const FAILURE: Record<"forbidden" | "not-found" | "elsewhere" | "retry", { message: LabelKey; locked: boolean }> = {
  forbidden: { message: "decision.forbidden", locked: true },
  "not-found": { message: "decision.notFound", locked: true },
  elsewhere: { message: "decision.elsewhere", locked: true },
  retry: { message: "decision.retry", locked: false },
}

/** One clean line of at most {@link DENY_REASON_MAX} characters, without an ellipsis; empty when nothing readable is left. */
function cleanReason(raw: string): string {
  return Array.from(cleanText(raw, Number.MAX_SAFE_INTEGER)).slice(0, DENY_REASON_MAX).join("").trim()
}

function Heading({ level, id, children }: { level: 1 | 2 | 3 | 4; id: string; children: ReactNode }) {
  const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4"
  return (
    <Tag id={id} className="apui-title">
      {children}
    </Tag>
  )
}

export function ApprovalRequest({
  approval,
  variant = "card",
  labels,
  locale,
  onDecide,
  denyReason,
  onRefresh,
  onOpen,
  onClose,
  extraActions,
  headingLevel,
}: ApprovalRequestProps) {
  const full = variant === "page"
  const uid = useId()
  const titleId = `${uid}-title`
  const [phase, setPhase] = useState<Phase>({ kind: "idle" })
  // A ref, not state: two clicks in the same tick must see the same lock.
  const lock = useRef(false)
  const alive = useRef(true)
  const decidedFor = useRef(approval.id)
  const [reason, setReason] = useState("")
  // Bumped when the component is reused for another request: an answer still in flight
  // for the earlier one is then ignored, whatever it says.
  const generation = useRef(0)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Another request in the same place: nothing carries over.
  if (decidedFor.current !== approval.id) {
    decidedFor.current = approval.id
    generation.current += 1
    lock.current = false
    if (phase.kind !== "idle") setPhase({ kind: "idle" })
    if (reason !== "") setReason("")
  }

  const run = useCallback(
    async (work: () => Promise<DecideResult | void>) => {
      if (lock.current) return
      lock.current = true
      const mine = generation.current
      const current = () => alive.current && generation.current === mine
      setPhase({ kind: "sending" })
      let result: DecideResult | void
      try {
        result = await work()
      } catch {
        result = { ok: false, reason: "retry" }
      }
      // Another request is on screen now: this answer is not about it.
      if (!current()) return
      if (result === undefined) {
        lock.current = false
        setPhase({ kind: "idle" })
        return
      }
      if (result.ok) {
        setPhase({ kind: "sent" })
        return
      }
      const failure = Object.hasOwn(FAILURE, result.reason) ? FAILURE[result.reason] : FAILURE.retry
      if (!failure.locked) lock.current = false
      setPhase({ kind: "error", message: failure.message, locked: failure.locked })
      if (result.reason === "elsewhere" && onRefresh) {
        try {
          await onRefresh()
        } catch {
          // The message above already says what happened; the app owns its own read errors.
        }
      }
    },
    [onRefresh],
  )

  const decide = (decision: ApprovalDecision) => {
    if (!onDecide) return
    // The reason goes with a deny only, and only when something readable is left of it.
    const text = decision === "deny" && denyReason ? cleanReason(reason) : ""
    void run(() => (text === "" ? onDecide(approval, decision) : onDecide(approval, decision, { reason: text })))
  }

  // A card with a page to go to shows a bounded preview; without one it shows everything it can.
  const compact = !full && onOpen !== undefined
  const model = describePreview(approval.preview, approval.title, compact ? COMPACT : FULL)
  // Nobody approves what they have not read: a compact card with anything left out offers no Approve.
  // Nor what it cannot tell who asked for: a requester absent or of a kind this page does not know never gets an Approve
  // here, and neither does a request whose content the daemon withheld from this reader.
  const knowsRequester = approval.requester !== undefined && approval.requester.kind !== "unrecognised" && approval.withheld === undefined
  const canApprove = (!compact || model.complete) && knowsRequester
  const pending = approval.state === "pending"
  const busy = phase.kind === "sending" || phase.kind === "sent" || (phase.kind === "error" && phase.locked)
  const level = headingLevel ?? (full ? 1 : 3)
  const title = approval.title.trim() !== "" ? approval.title : approval.id
  const hasControls = pending && (onDecide !== undefined || (extraActions?.length ?? 0) > 0)

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // Escape in the reason field must not close the page and lose what was typed.
    if (e.target instanceof HTMLElement && e.target.dataset.slot === "deny-reason") return
    if (full && onClose && e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault()
      onClose()
    }
  }

  return (
    <article
      className="apui apui-request"
      data-slot="approval"
      data-variant={variant}
      data-category={approval.category ?? "unknown"}
      data-state={approval.state ?? "unknown"}
      aria-labelledby={titleId}
      aria-busy={phase.kind === "sending" ? "true" : undefined}
      onKeyDown={onKeyDown}
    >
      <header className="apui-header">
        <Heading level={level} id={titleId}>
          <SafeText value={title} max={full ? 300 : 160} labels={labels} />
        </Heading>
        <div className="apui-badges">
          <TypeBadge category={approval.category} verified={approval.categoryVerified} labels={labels} />
          <OriginBadge source={approval.source} labels={labels} />
        </div>
      </header>

      <Facts approval={approval} labels={labels} />

      <PreviewDetails model={model} mode={compact ? "compact" : "full"} labels={labels} />

      {full && (approval.requestedAt || approval.expiresAt) ? (
        <dl className="apui-facts">
          {approval.requestedAt ? (
            <div className="apui-fact">
              <dt>{label(labels, "fact.requested")}</dt>
              <dd>
                <When iso={approval.requestedAt} locale={locale} />
              </dd>
            </div>
          ) : null}
          {approval.expiresAt ? (
            <div className="apui-fact">
              <dt>{label(labels, "fact.expires")}</dt>
              <dd>
                <When iso={approval.expiresAt} locale={locale} />
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {phase.kind === "sending" ? (
        <p className="apui-status" role="status">
          {label(labels, "decision.sending")}
        </p>
      ) : phase.kind === "sent" ? (
        <p className="apui-status" role="status">
          {label(labels, "decision.sent")}
        </p>
      ) : phase.kind === "error" ? (
        <p className="apui-status apui-error" role="alert">
          {label(labels, phase.message)}
        </p>
      ) : null}

      {hasControls && onDecide && !canApprove ? (
        <p className="apui-note" data-slot={knowsRequester ? "approve-on-page" : "unknown-requester"}>
          {label(labels, knowsRequester ? "preview.approveOnPage" : "preview.unknownRequester")}
        </p>
      ) : null}

      {hasControls && onDecide && denyReason ? (
        <div className="apui-reason" data-slot="deny-reason-field">
          <label htmlFor={`${uid}-reason`}>{label(labels, "decision.reasonLabel")}</label>
          <input
            id={`${uid}-reason`}
            type="text"
            data-slot="deny-reason"
            className="apui-input"
            value={reason}
            maxLength={DENY_REASON_MAX}
            disabled={busy}
            autoComplete="off"
            enterKeyHint="done"
            aria-describedby={`${uid}-reason-hint`}
            onChange={e => setReason(e.target.value)}
          />
          <p id={`${uid}-reason-hint`} className="apui-muted">
            {label(labels, "decision.reasonHint")}
          </p>
        </div>
      ) : null}

      <div className="apui-actions" role="group" aria-label={label(labels, "decision.group")} hidden={!hasControls && !onOpen && !(full && onClose)}>
        {hasControls && onDecide ? (
          <>
            {canApprove ? (
              <button type="button" className="apui-button apui-primary" disabled={busy} onClick={() => decide("approve")}>
                {label(labels, "action.approve")}
              </button>
            ) : null}
            <button type="button" className="apui-button" disabled={busy} onClick={() => decide("deny")}>
              {label(labels, "action.deny")}
            </button>
          </>
        ) : null}
        {hasControls
          ? (extraActions ?? []).map(action => (
              <button
                key={action.id}
                type="button"
                className="apui-button"
                disabled={busy}
                onClick={() => void run(async () => (await action.run(approval), undefined))}
              >
                <SafeText value={action.label} max={80} labels={labels} />
              </button>
            ))
          : null}
        {!full && onOpen ? (
          <button type="button" className="apui-button apui-quiet" onClick={() => onOpen(approval)}>
            {label(labels, "action.view")}
            <span className="apui-visually-hidden">: {cleanText(title, 160)}</span>
          </button>
        ) : null}
        {full && onClose ? (
          <button type="button" className="apui-button apui-quiet" onClick={onClose}>
            {label(labels, "action.close")}
          </button>
        ) : null}
      </div>
    </article>
  )
}

/** The reading page: the same component, in its full variant. */
export function ApprovalPage(props: Omit<ApprovalRequestProps, "variant">) {
  return <ApprovalRequest {...props} variant="page" />
}

/** The compact card: the same component, in its card variant. */
export function ApprovalCard(props: Omit<ApprovalRequestProps, "variant">) {
  return <ApprovalRequest {...props} variant="card" />
}
