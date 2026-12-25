/** Search the mailbox; every result opens its conversation. */
import { escapeHtml } from "@agentproto/app-shell"
import type { SearchResult } from "../mail.js"
import { t } from "../strings/index.js"
import { renderSkeleton } from "../view.js"

export type SearchState =
  | { kind: "idle" }
  | { kind: "loading"; query: string }
  | { kind: "error"; query: string }
  | { kind: "ready"; query: string; result: SearchResult }

function form(query: string): string {
  return `<form data-action="search" role="search"><input type="search" name="q" value="${escapeHtml(query)}" placeholder="${escapeHtml(t("search.placeholder"))}" aria-label="${escapeHtml(t("search.label"))}"> <button type="submit" class="btn primary">${escapeHtml(t("search.submit"))}</button></form>`
}

export function renderSearch(state: SearchState): string {
  const query = state.kind === "idle" ? "" : state.query
  let body = ""
  if (state.kind === "loading") body = renderSkeleton()
  else if (state.kind === "error") {
    body = `<div class="as-issue as-issue--warn" data-state="search.error.title"><div class="as-copy"><strong>${escapeHtml(t("search.error.title"))}</strong><small>${escapeHtml(t("search.error.body"))}</small></div></div>`
  } else if (state.kind === "ready") {
    const { hits, more } = state.result
    body =
      hits.length === 0
        ? `<p class="muted" data-slot="no-results">${escapeHtml(t("search.empty"))}</p>`
        : `<ul data-slot="results">${hits
            .map(
              h => `<li data-hit="${escapeHtml(h.id)}"><a href="#/thread/${encodeURIComponent(h.threadId)}" data-action="open-thread"><b>${escapeHtml(h.subject)}</b></a><br><small>${escapeHtml(h.from)} · ${escapeHtml(h.at)}</small><br><small class="muted">${escapeHtml(h.snippet)}</small></li>`,
            )
            .join("")}</ul>${more ? `<p class="muted">${escapeHtml(t("search.more"))}</p>` : ""}`
  }
  return `<section class="as-section" data-slot="search">${form(query)}${body}</section>`
}
