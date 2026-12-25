/** Settings page, "Mailboxes and rights". Pure renderer: model in, HTML out. */
import { escapeHtml } from "@agentproto/app-shell"
import type { Rights, SettingsModel } from "../mail.js"
import { t, type StringKey } from "../strings/index.js"
import { renderAction, renderSkeleton } from "../view.js"

export type SettingsState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; model: SettingsModel; saveFailed?: boolean; saving?: boolean }

const RIGHTS: Array<keyof Rights> = ["read", "triage", "compose", "send"]

const note = (title: StringKey, body: StringKey, action = "") =>
  `<div class="as-issue as-issue--warn" data-state="${title}"><div class="as-copy"><strong>${escapeHtml(t(title))}</strong><small>${escapeHtml(t(body))}</small>${action ? `<div class="as-actions">${action}</div>` : ""}</div></div>`

const retry = `<button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button>`

function select(action: string, label: StringKey, none: StringKey, options: Array<[string, string]>, value: string | null): string {
  const opts = options.map(([v, name]) => `<option value="${escapeHtml(v)}"${v === value ? " selected" : ""}>${escapeHtml(name)}</option>`)
  return `<select data-action="${action}" aria-label="${escapeHtml(t(label))}"><option value=""${value ? "" : " selected"}>${escapeHtml(t(none))}</option>${opts.join("")}</select>`
}

function field(label: StringKey, help: StringKey, control: string): string {
  return `<div class="as-field"><label><b>${escapeHtml(t(label))}</b></label><small>${escapeHtml(t(help))}</small><div>${control}</div></div>`
}

function rightsInWords(rights: Rights): string {
  const items = RIGHTS.map(key => {
    const on = rights[key]
    const label = `settings.rights.${key}.${on ? "yes" : "no"}` as StringKey
    return `<li data-right="${key}" data-allowed="${on}">${escapeHtml(t(label))}</li>`
  })
  return `<ul aria-label="${escapeHtml(t("settings.rights.title"))}">${items.join("")}</ul>`
}

function linkOrConsigne(url: string | undefined): string {
  if (!url) return `<p class="muted" data-slot="connections-help">${escapeHtml(t("settings.link.none"))}</p>`
  return `<p><a class="btn" href="${escapeHtml(url)}" data-action="open-connections">${escapeHtml(t("settings.link.open"))}</a></p>`
}

/** Where the app's agents and workflows are listed. */
function appSection(): string {
  return `<h3>${escapeHtml(t("settings.section.app"))}</h3><p class="muted">${escapeHtml(t("settings.app.help"))}</p><p data-slot="app-links"><a class="btn" href="#/agents" data-action="go-agents">${escapeHtml(t("settings.app.agents"))}</a> <a class="btn" href="#/workflows" data-action="go-workflows">${escapeHtml(t("settings.app.workflows"))}</a></p>`
}

export function renderSettings(state: SettingsState): string {
  if (state.kind === "loading") return renderSkeleton()
  if (state.kind === "error") return `${note("settings.loadError.title", "settings.loadError.body", retry)}${appSection()}`
  const { model } = state
  const parts: string[] = [`<h3>${escapeHtml(t("settings.section.mailboxes"))}</h3>`]
  if (state.saveFailed) parts.push(note("settings.error.title", "settings.error.body"))
  if (state.saving) parts.push(`<p class="muted" role="status">${escapeHtml(t("settings.saving"))}</p>`)

  if (model.connections.length === 0) parts.push(note("settings.connection.empty.title", "settings.connection.empty.body"))
  const names: Array<[string, string]> = model.connections.map(a => [a, a])
  // A saved connection the host no longer lists stays visible, so the choice is never silently lost.
  if (model.connection && !model.connections.includes(model.connection)) names.push([model.connection, model.connection])
  parts.push(field("settings.connection.label", "settings.connection.help", select("connection", "settings.connection.label", "settings.connection.none", names, model.connection)))

  const mb = model.mailboxes
  if (mb.kind === "no-connection") {
    parts.push(`<p class="muted">${escapeHtml(t("settings.mailbox.chooseConnection"))}</p>`)
  } else if (mb.kind === "unreachable") {
    parts.push(note("settings.unreachable.title", "settings.unreachable.body", retry))
  } else if (mb.kind === "none") {
    parts.push(note("settings.noMailbox.title", "settings.noMailbox.body", retry))
  } else {
    const boxes: Array<[string, string]> = mb.mailboxes.map(m => [m.id, m.address ?? m.id])
    parts.push(field("settings.mailbox.label", "settings.mailbox.help", select("settings-mailbox", "settings.mailbox.label", "settings.mailbox.none", boxes, mb.current?.id ?? null)))
    if (mb.current) {
      const rights = mb.current.rights
      parts.push(`<h4>${escapeHtml(t("settings.rights.title"))}</h4>${rightsInWords(rights)}`)
      parts.push(
        `<h4>${escapeHtml(t("settings.actions.title"))}</h4>${renderAction(rights, "triage", t("settings.actions.sort"), "go-sort")}`,
      )
      if (!rights.triage) parts.push(`<p class="muted" data-slot="sort-reason">${escapeHtml(t("settings.actions.reason"))}</p>`)
    }
  }
  parts.push(linkOrConsigne(model.connectionsUrl))
  parts.push(appSection())
  return `<section class="as-section" data-slot="settings">${parts.join("")}</section>`
}
