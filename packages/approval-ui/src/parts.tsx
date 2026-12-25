/**
 * The small parts of a request: text, the type badge, the origin, the state
 * and the four facts. Each one states its value in words; colour only adds.
 * A value this package does not know is shown as it is.
 */

import type { ReactNode } from "react"

import { fill, label, labelOfValue, type Labels } from "./labels.js"
import { cleanBlock, cleanLine, cleanText } from "./text.js"
import type { ApprovalItem, ApprovalRequester } from "./types.js"

/**
 * Requester text, rendered as text only. `dir="auto"` isolates its direction from the page.
 * A text that was cut says so in words, never only with an ellipsis.
 */
export function SafeText({
  value,
  max,
  multiline = false,
  labels,
}: {
  value: string
  max: number
  multiline?: boolean
  labels?: Labels
}) {
  const { text, cut } = multiline ? cleanBlock(value, max) : cleanLine(value, max)
  return (
    <>
      <span dir="auto" className={multiline ? "apui-text apui-multiline" : "apui-text"}>
        {text}
      </span>
      {cut ? <span className="apui-muted"> {label(labels, "preview.shortened")}</span> : null}
    </>
  )
}

type Tone = "neutral" | "wait" | "ok" | "warn" | "no"

const STATE_STYLE: Readonly<Record<string, { glyph: string; tone: Tone }>> = {
  pending: { glyph: "…", tone: "wait" },
  granted: { glyph: "✓", tone: "ok" },
  delivered: { glyph: "✓", tone: "ok" },
  resumed: { glyph: "✓", tone: "ok" },
  transmitted: { glyph: "✓", tone: "ok" },
  consumed: { glyph: "✓", tone: "neutral" },
  not_applied: { glyph: "!", tone: "warn" },
  denied: { glyph: "✕", tone: "no" },
  expired: { glyph: "–", tone: "neutral" },
  cancelled: { glyph: "–", tone: "neutral" },
}

export function StateBadge({ state, labels }: { state: string | undefined; labels?: Labels }) {
  const known = state !== undefined && Object.hasOwn(STATE_STYLE, state)
  const style = known ? STATE_STYLE[state]! : { glyph: "?", tone: "warn" as Tone }
  const { text } = labelOfValue(labels, "state", state)
  return (
    <span className="apui-badge" data-kind="state" data-tone={style.tone}>
      <span className="apui-glyph" aria-hidden="true">
        {style.glyph}
      </span>
      <span>{text}</span>
    </span>
  )
}

export function TypeBadge({
  category,
  verified,
  labels,
}: {
  category: string | undefined
  verified: boolean
  labels?: Labels
}) {
  const { text, known } = labelOfValue(labels, "category", category)
  return (
    <span className="apui-badge" data-kind="type" data-known={known ? "true" : "false"}>
      <span>{text}</span>
      {category !== undefined && !verified ? (
        <span className="apui-muted"> ({label(labels, "category.unverified")})</span>
      ) : null}
    </span>
  )
}

/** The origin: where the request comes from, and whether the daemon vouches for it. */
export function OriginBadge({ source, labels }: { source: ApprovalItem["source"]; labels?: Labels }) {
  const verified = source?.verified === true
  const kind = source ? labelOfValue(labels, "source", source.type).text : undefined
  const named = source ? [kind, source.id === "" ? undefined : cleanText(source.id, 80)].filter(Boolean).join(" · ") : undefined
  return (
    <span className="apui-badge" data-kind="origin" data-tone={verified ? "ok" : "warn"} data-verified={verified ? "true" : "false"}>
      <span className="apui-glyph" aria-hidden="true">
        {verified ? "✓" : "!"}
      </span>
      <span>
        {named ?? label(labels, "origin.none")}
        {" · "}
        {verified ? label(labels, "origin.verified") : label(labels, "origin.unverified")}
      </span>
    </span>
  )
}

export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="apui-fact">
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/**
 * Who asked, from what the daemon recorded: a session (with its agent label and
 * its operator when the daemon proved it), the local operator, or unknown. A
 * session the sender only named is shown as that, never as an identity.
 */
export function Requester({ approval, labels }: { approval: ApprovalItem; labels?: Labels }) {
  const by: ApprovalRequester | undefined = approval.requester
  const parts: string[] = []
  if (by?.kind === "session") {
    parts.push(fill(label(labels, "requester.session"), { id: cleanText(by.sessionId, 80) }))
    if (by.agentId) parts.push(fill(label(labels, "requester.agent"), { id: cleanText(by.agentId, 80) }))
    parts.push(
      by.operator
        ? fill(label(labels, "requester.operator"), { id: cleanText(by.operator, 80) })
        : label(labels, "requester.operatorUnknown"),
    )
  } else if (by?.kind === "operator") {
    parts.push(label(labels, "requester.local"))
  } else if (by?.kind === "appDevice") {
    parts.push(fill(label(labels, "requester.appDevice"), { app: cleanText(by.appId, 120), key: cleanText(by.deviceShort, 12) }))
  } else if (by?.kind === "unrecognised") {
    parts.push(label(labels, "requester.unrecognised"))
  } else if (!approval.forSession) {
    parts.push(label(labels, "unknown"))
  }
  if (approval.forSession) {
    parts.push(fill(label(labels, "requester.forSession"), { id: cleanText(approval.forSession, 80) }))
  }
  return <span dir="auto" className="apui-text">{parts.join(" · ")}</span>
}

/** The facts, never merged: subject, who asked, control, reason, state. Each reads `unknown` when the daemon did not say. */
export function Facts({ approval, labels }: { approval: ApprovalItem; labels?: Labels }) {
  const control = labelOfValue(labels, "control", approval.control)
  const reason = labelOfValue(labels, "reason", approval.reason)
  return (
    <dl className="apui-facts" data-slot="facts">
      <Fact name={label(labels, "fact.subject")}>
        {approval.target !== undefined && approval.target !== "" ? (
          <SafeText value={approval.target} max={200} labels={labels} />
        ) : (
          label(labels, "unknown")
        )}
      </Fact>
      <Fact name={label(labels, "fact.requester")}>
        <Requester approval={approval} labels={labels} />
      </Fact>
      <Fact name={label(labels, "fact.control")}>{control.text}</Fact>
      <Fact name={label(labels, "fact.reason")}>{reason.text}</Fact>
      <Fact name={label(labels, "fact.state")}>
        <StateBadge state={approval.state} labels={labels} />
      </Fact>
    </dl>
  )
}

/** A date for people, in the app's locale. An unreadable date is shown as it came, cleaned. */
export function When({ iso, locale }: { iso: string; locale?: string }) {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return <SafeText value={iso} max={60} />
  let text: string
  try {
    text = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  } catch {
    text = new Date(at).toISOString()
  }
  return <time dateTime={new Date(at).toISOString()}>{text}</time>
}

export { fill }
