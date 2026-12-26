/** "To answer": mail from real people that stayed in the mailbox, as the latest pass recorded it. */
import { escapeHtml } from "@agentproto/app-shell"
import type { WaitingItem, WaitingList } from "../mail.js"
import { t } from "../strings/index.js"
import { renderSkeleton } from "../view.js"

export type InboxState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; waiting: WaitingList | null }

const DAY_MS = 86_400_000

function age(item: WaitingItem, now: number): string {
  if (!item.receivedAt) return `<span class="muted" data-measure="none">${escapeHtml(t("state.notMeasured"))}</span>`
  const days = Math.max(0, Math.floor((now - Date.parse(item.receivedAt)) / DAY_MS))
  const label = days === 0 ? t("inbox.age.today") : days === 1 ? t("inbox.age.one") : `${days} ${t("inbox.age.many")}`
  return `<span data-age="${days}">${escapeHtml(label)}</span>`
}

function row(item: WaitingItem, now: number): string {
  const subject = escapeHtml(item.subject)
  const title = item.threadId ? `<a href="#/thread/${encodeURIComponent(item.threadId)}" data-action="open-thread">${subject}</a>` : subject
  const label = (k: "reason" | "age" | "reply") => escapeHtml(t(`inbox.col.${k}`))
  return `<tr role="row" data-waiting="true"><td role="cell" data-col="from">${escapeHtml(item.from)}</td><td role="cell" data-col="subject">${title}</td><td role="cell" data-col="reason" data-slot="reason" data-label="${label("reason")}">${escapeHtml(item.reason)}</td><td role="cell" data-col="age" data-label="${label("age")}">${age(item, now)}</td><td role="cell" data-col="reply" data-slot="reply" data-label="${label("reply")}">${escapeHtml(t("inbox.reply.none"))}</td></tr>`
}

function lastRun(waiting: WaitingList | null): string {
  const when = waiting?.updatedAt && !Number.isNaN(Date.parse(waiting.updatedAt)) ? new Date(waiting.updatedAt).toISOString().slice(0, 16).replace("T", " ") : undefined
  const line = when ? `${t("inbox.lastRun")}: ${when} UTC` : t("inbox.noRun")
  return `<p class="muted" data-slot="last-run">${escapeHtml(line)}</p>`
}

export function renderInbox(state: InboxState, now: number = Date.now()): string {
  if (state.kind === "loading") return renderSkeleton()
  if (state.kind === "error") {
    return `<div class="as-issue as-issue--warn" data-state="inbox.error.title"><div class="as-copy"><strong>${escapeHtml(t("inbox.error.title"))}</strong><small>${escapeHtml(t("inbox.error.body"))}</small><div class="as-actions"><button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button></div></div></div>`
  }
  const items = state.waiting?.items ?? []
  if (items.length === 0) {
    return `<section class="as-section" data-slot="inbox"><div class="as-issue as-issue--calm" data-state="inbox.empty.title"><div class="as-copy"><strong>${escapeHtml(t("inbox.empty.title"))}</strong><small>${escapeHtml(t("inbox.empty.body"))}</small></div></div>${lastRun(state.waiting)}</section>`
  }
  const head = (["from", "subject", "reason", "age", "reply"] as const).map(k => `<th role="columnheader">${escapeHtml(t(`inbox.col.${k}`))}</th>`).join("")
  return `<section class="as-section" data-slot="inbox"><table class="waiting" role="table"><thead role="rowgroup"><tr role="row">${head}</tr></thead><tbody role="rowgroup">${items.map(i => row(i, now)).join("")}</tbody></table>${lastRun(state.waiting)}</section>`
}
