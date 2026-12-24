/** Detail of one pass: the mails filed per family, the session link and the undo. Pure renderer. */
import { escapeHtml } from "@agentproto/app-shell"
import type { Rights, RunDetail } from "../mail.js"
import { t, type StringKey } from "../strings/index.js"
import { renderAction, renderSkeleton } from "../view.js"
import { formatDate, formatTime, notMeasured } from "./history.js"

export type RunState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "missing" }
  | {
      kind: "ready"
      run: RunDetail
      /** Id of the session that ran the pass; undefined while unknown or when none matches. */
      session?: string
      /** What the current mailbox allows; undefined when no mailbox is ready. */
      rights?: Rights
      step: "idle" | "confirm" | "working"
      failed?: boolean
    }

/** The pass id in `#/run/<id>`, or undefined. */
export function runIdFromHash(hash: string): string | undefined {
  const m = /^#\/run\/([^/]+)$/.exec(hash)
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1]!)
  } catch {
    return undefined
  }
}

const back = () => `<p><a href="#/history" data-action="back">${escapeHtml(t("run.back"))}</a></p>`

function note(kind: string, title: StringKey, body: StringKey, action = ""): string {
  return `<div class="as-issue as-issue--${kind}" data-state="${title}"><div class="as-copy"><strong>${escapeHtml(t(title))}</strong><small>${escapeHtml(t(body))}</small>${action ? `<div class="as-actions">${action}</div>` : ""}</div></div>`
}

function families(run: RunDetail): string {
  return run.families
    .map(f => {
      const mails =
        f.filed_mails.length === 0
          ? `<p class="muted">${escapeHtml(t("run.family.none"))}</p>`
          : `<ul data-slot="mails">${f.filed_mails.map(m => `<li data-mail="${escapeHtml(m.id)}"><b>${escapeHtml(m.from)}</b> ${escapeHtml(m.subject)}</li>`).join("")}</ul>`
      const filed = f.filed === null ? notMeasured() : escapeHtml(t("run.family.filed").replace("{n}", String(f.filed)))
      return `<section data-family="${escapeHtml(f.id)}"><h4>${escapeHtml(f.id)} <small>${filed}</small></h4>${mails}</section>`
    })
    .join("")
}

function undoArea(state: Extract<RunState, { kind: "ready" }>): string {
  const { run, rights, step } = state
  if (run.status === "undone") return `<p data-slot="undone">${escapeHtml(t("run.undone.on").replace("{date}", run.undone_at ? formatDate(run.undone_at) : ""))}</p>`
  if (run.status !== "succeeded") return ""
  const total = run.families.reduce((n, f) => n + f.filed_mails.length, 0)
  if (total === 0) return `<p class="muted" data-slot="undo-reason">${escapeHtml(t("run.undo.nothing"))}</p>`
  if (!run.undo_target?.connection) return `<p class="muted" data-slot="undo-reason">${escapeHtml(t("run.undo.noTarget"))}</p>`
  const failed = state.failed ? note("warn", "run.undo.error.title", "run.undo.error.body") : ""
  if (step === "working") return `<p class="muted" role="status" data-slot="undo-working">${escapeHtml(t("run.undo.working"))}</p>`
  if (step === "confirm") {
    return `${failed}<div class="as-issue as-issue--warn" data-slot="undo-confirm"><div class="as-copy"><strong>${escapeHtml(t("run.undo.confirm.title"))}</strong><small>${escapeHtml(t("run.undo.confirm.body").replace("{n}", String(total)))}</small><div class="as-actions"><button type="button" class="btn primary" data-action="undo-confirm">${escapeHtml(t("run.undo.confirm.yes"))}</button><button type="button" class="btn" data-action="undo-cancel">${escapeHtml(t("run.undo.confirm.no"))}</button></div></div></div>`
  }
  const reason = rights?.triage ? "" : `<p class="muted" data-slot="undo-reason">${escapeHtml(t("run.undo.noRight"))}</p>`
  return `${failed}${renderAction(rights, "triage", t("run.undo.button"), "undo")}${reason}`
}

export function renderRun(state: RunState): string {
  if (state.kind === "loading") return renderSkeleton()
  if (state.kind === "error") {
    const retry = `<button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button>`
    return `${back()}${note("warn", "history.loadError.title", "run.loadError.body", retry)}`
  }
  if (state.kind === "missing") return `${back()}${note("calm", "run.notFound.title", "run.notFound.body")}`
  const { run, session } = state
  const link = session
    ? `<span data-slot="session">${escapeHtml(t("run.session.label"))}: <code>${escapeHtml(session)}</code></span>`
    : `<span data-slot="session">${notMeasured()}</span>`
  const errors = run.errors.length === 0 ? "" : `<h4>${escapeHtml(t("run.errors.title"))}</h4><ul data-slot="errors">${run.errors.map(e => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
  const title = t("run.title").replace("{date}", `${formatDate(run.started_at)} ${formatTime(run.started_at)}`)
  return `<section class="as-section" data-slot="run">${back()}<h3>${escapeHtml(title)} <span class="tag" data-status="${run.status}">${escapeHtml(t(`history.status.${run.status}` as StringKey))}</span></h3><p>${link}</p>${families(run)}${errors}${undoArea(state)}</section>`
}
