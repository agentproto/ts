/** One conversation, read through the connector. */
import { escapeHtml } from "@agentproto/app-shell"
import type { Mailbox, ThreadView } from "../mail.js"
import { threadLink } from "../mail.js"
import { t } from "../strings/index.js"
import { renderSkeleton } from "../view.js"

export type ThreadState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; thread: ThreadView; mailbox: Mailbox }

export function renderThread(state: ThreadState): string {
  if (state.kind === "loading") return renderSkeleton()
  const back = `<p><a href="#/inbox" data-action="back">${escapeHtml(t("thread.back"))}</a></p>`
  if (state.kind === "error") {
    return `${back}<div class="as-issue as-issue--warn" data-state="thread.error.title"><div class="as-copy"><strong>${escapeHtml(t("thread.error.title"))}</strong><small>${escapeHtml(t("thread.error.body"))}</small></div></div>`
  }
  const link = threadLink(state.thread, state.mailbox)
  const open = link
    ? `<a class="btn" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" data-action="open-mailbox">${escapeHtml(t("thread.open"))}</a>`
    : `<span class="muted" data-measure="none" data-slot="no-link">${escapeHtml(t("thread.noLink"))} · ${escapeHtml(t("state.notMeasured"))}</span>`
  const messages = state.thread.messages.map(
    m => `<article class="as-field" data-message="${escapeHtml(m.id)}"><b>${escapeHtml(m.subject)}</b><small>${escapeHtml(t("thread.from"))}: ${escapeHtml(m.from)} · ${escapeHtml(t("thread.to"))}: ${escapeHtml(m.to)} · ${escapeHtml(m.at)}</small><p style="white-space:pre-wrap">${escapeHtml(m.body)}</p></article>`,
  )
  const body = messages.length === 0 ? `<p class="muted">${escapeHtml(t("thread.empty"))}</p>` : messages.join("")
  return `${back}<section class="as-section" data-slot="thread"><p>${open}</p>${body}</section>`
}
