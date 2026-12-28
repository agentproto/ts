/** History page: totals, health of the triage and one line per pass. Pure renderer: model in, HTML out. */
import { escapeHtml } from "@agentproto/app-shell"
import { COUNTER_KEYS, type Counters, type FamilyLine, type RunList, type RunRow } from "../mail.js"
import { t, type StringKey } from "../strings/index.js"
import { renderSkeleton } from "../view.js"

export type HistoryState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; list: RunList }

const PERIODS = ["day", "week", "month"] as const

const pad = (n: number) => String(n).padStart(2, "0")

/** Local date as YYYY-MM-DD. */
export function formatDate(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local time as HH:MM. */
export function formatTime(iso: string): string {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A value that was not measured is never shown as 0. */
export const notMeasured = (): string => `<span class="muted" data-measure="none">${escapeHtml(t("state.notMeasured"))}</span>`

const value = (n: number | null): string => (n === null ? notMeasured() : `<span data-measure="value">${n}</span>`)

function banner(kind: string, title: StringKey, body: StringKey, action: string): string {
  return `<div class="as-issue as-issue--${kind}" data-state="${title}"><div class="as-copy"><strong>${escapeHtml(t(title))}</strong><small>${escapeHtml(t(body))}</small><div class="as-actions">${action}</div></div></div>`
}

function totalsTable(totals: Record<(typeof PERIODS)[number], Counters>): string {
  const head = PERIODS.map(p => `<th scope="col">${escapeHtml(t(`history.period.${p}` as StringKey))}</th>`).join("")
  const rows = COUNTER_KEYS.map(key => {
    // Each figure carries its period: the phone layout stacks the row and hides the header.
    const cells = PERIODS.map(p => `<td data-counter="${key}" data-period="${p}" data-label="${escapeHtml(t(`history.period.${p}` as StringKey))}">${value(totals[p][key])}</td>`).join("")
    return `<tr><th scope="row">${escapeHtml(t(`history.counter.${key}` as StringKey))}</th>${cells}</tr>`
  })
  return `<table class="as-table" data-slot="totals"><caption>${escapeHtml(t("history.totals.title"))}</caption><thead><tr><td></td>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`
}

function healthBlock(list: RunList): string {
  const h = list.health
  const last = h.last_success ? `${formatDate(h.last_success)} ${formatTime(h.last_success)}` : null
  const item = (label: StringKey, body: string, slot: string) => `<li data-health="${slot}"><b>${escapeHtml(t(label))}</b> ${body}</li>`
  const none = `<span class="muted">${escapeHtml(t("history.health.none"))}</span>`
  return `<ul data-slot="health" aria-label="${escapeHtml(t("history.health.title"))}">${[
    item("history.health.lastSuccess", last ? escapeHtml(last) : notMeasured(), "last-success"),
    item("history.health.noReport", h.without_report.length === 0 ? none : String(h.without_report.length), "without-report"),
    item("history.health.truncated", h.last_truncated ? escapeHtml(h.last_truncated) : none, "truncated"),
  ].join("")}</ul>`
}

function sum(values: Array<number | null>): number | null {
  // One unmeasured family makes the whole figure unmeasured: a partial sum would read as a count.
  return values.some(v => v === null) || values.length === 0 ? null : (values as number[]).reduce((a, b) => a + b, 0)
}

function familyCells(run: RunRow): string {
  if (run.reached_mailbox === false) return `<span class="muted" data-slot="unreached">${escapeHtml(t("history.row.unreached"))}</span>`
  const lines: FamilyLine[] = run.by_family ?? []
  if (lines.length === 0) return notMeasured()
  const filed = lines.map(f => `<li data-family="${escapeHtml(f.id)}">${escapeHtml(f.id)}: ${value(f.filed)}</li>`).join("")
  return `<ul class="inline" data-slot="filed">${filed}</ul> <span data-slot="left">${escapeHtml(t("history.row.left"))}: ${value(sum(lines.map(f => f.remaining)))}</span> <span data-slot="held">${escapeHtml(t("history.row.held"))}: ${value(sum(lines.map(f => f.held_by_guard)))}</span>`
}

function truncatedBadge(run: RunRow): string {
  if (run.truncated !== true) return ""
  const left = sum((run.by_family ?? []).filter(f => f.truncated === true).map(f => f.remaining))
  const detail = left === null ? "" : ` · ${escapeHtml(t("history.truncated.left").replace("{n}", String(left)))}`
  return `<span class="tag warn" data-badge="truncated">${escapeHtml(t("history.truncated"))}${detail}</span>`
}

function runRow(run: RunRow): string {
  const status = `<span class="tag ${run.status === "succeeded" ? "pass" : run.status === "failed" ? "fail" : ""}" data-status="${run.status}">${escapeHtml(t(`history.status.${run.status}` as StringKey))}</span>`
  const undone = run.status === "undone" && run.undone_at ? ` <small data-slot="undone-on">${escapeHtml(t("run.undone.on").replace("{date}", formatDate(run.undone_at)))}</small>` : ""
  return `<li class="as-row" data-run="${escapeHtml(run.id)}" data-status="${run.status}"><b>${escapeHtml(formatDate(run.started_at))}</b> ${escapeHtml(formatTime(run.started_at))} ${status}${undone} ${familyCells(run)} ${truncatedBadge(run)} <a href="#/run/${encodeURIComponent(run.id)}" data-action="open-run">${escapeHtml(t("history.row.open"))}</a></li>`
}

export function renderHistory(state: HistoryState): string {
  if (state.kind === "loading") return renderSkeleton()
  if (state.kind === "error") {
    const retry = `<button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button>`
    return banner("warn", "history.loadError.title", "history.loadError.body", retry)
  }
  const { list } = state
  const parts: string[] = []
  if (list.health.no_report_for_over_a_day) {
    parts.push(banner("warn", "history.silent.title", "history.silent.body", `<button type="button" class="btn" data-action="go-more">${escapeHtml(t("history.silent.action"))}</button>`))
  }
  if (list.runs.length === 0) {
    parts.push(banner("calm", "history.empty.title", "history.empty.body", ""))
    return `<section class="as-section" data-slot="history">${parts.join("")}</section>`
  }
  parts.push(totalsTable(list.totals))
  parts.push(`<h3>${escapeHtml(t("history.health.title"))}</h3>${healthBlock(list)}`)
  parts.push(`<h3>${escapeHtml(t("history.list.title"))}</h3><ul class="as-list" data-slot="runs">${list.runs.map(runRow).join("")}</ul>`)
  return `<section class="as-section" data-slot="history">${parts.join("")}</section>`
}
