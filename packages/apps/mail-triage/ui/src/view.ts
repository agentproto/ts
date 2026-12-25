/** Pure renderers: state in, HTML string out. No DOM access, no host calls. */
import { escapeHtml } from "@agentproto/app-shell"
import type { Mailbox, MailboxState, Rights } from "./mail.js"
import { mailboxLink } from "./mail.js"
import { t, type StringKey } from "./strings/index.js"

export type ScreenState = { kind: "loading" } | { kind: "bridge-error" } | MailboxState

const RIGHT_LABELS: Array<[keyof Rights, StringKey]> = [
  ["read", "rights.read"],
  ["triage", "rights.triage"],
  ["compose", "rights.compose"],
  ["send", "rights.send"],
]

export function renderSkeleton(): string {
  const row = `<div class="as-sk-row"><span class="as-sk"></span><div><span class="as-sk"></span><span class="as-sk"></span></div></div>`
  return `<div class="as-skeleton" role="status" aria-label="${escapeHtml(t("state.loading"))}">${row.repeat(3)}</div>`
}

function issue(kind: string, title: StringKey, body: StringKey, action: string): string {
  return `<div class="as-issue as-issue--${kind}" data-state="${title}"><div class="as-copy"><strong>${escapeHtml(t(title))}</strong><small>${escapeHtml(t(body))}</small><div class="as-actions">${action}</div></div></div>`
}

/** A link only when the installation names its host's connections page. */
export function connectionsLink(url: string | undefined, label: StringKey): string {
  if (!url) return ""
  return `<a class="btn" href="${escapeHtml(url)}" data-action="open-connections">${escapeHtml(t(label))}</a>`
}

const retryButton = () => `<button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button>`

const notMeasured = () => `<span class="muted" data-measure="none">${escapeHtml(t("state.notMeasured"))}</span>`

/** Rights in plain words: what the mailbox allows, one chip per right. */
export function renderRights(rights: Rights): string {
  const chips = RIGHT_LABELS.map(([key, label]) => {
    const on = rights[key]
    return `<li class="tag ${on ? "pass" : "fail"}" data-right="${key}" data-allowed="${on}">${escapeHtml(t(label))}: ${escapeHtml(t(on ? "rights.allowed" : "rights.denied"))}</li>`
  })
  return `<ul class="rights" aria-label="${escapeHtml(t("rights.title"))}">${chips.join("")}</ul>`
}

/** An action button that stays greyed while the mailbox lacks the right it needs. */
export function renderAction(rights: Rights | undefined, needs: keyof Rights, label: string, action: string): string {
  const off = !rights?.[needs]
  return `<button type="button" class="btn${off ? "" : " primary"}" data-action="${escapeHtml(action)}" data-needs="${needs}"${off ? ' disabled aria-disabled="true"' : ""}>${escapeHtml(label)}</button>`
}

export function renderMailboxPicker(state: ScreenState): string {
  if (state.kind !== "ready") return ""
  const { current, mailboxes } = state
  const name = (m: Mailbox) => escapeHtml(m.address ?? m.id)
  const picker =
    mailboxes.length > 1
      ? `<select data-action="mailbox" aria-label="${escapeHtml(t("mailbox.change"))}">${mailboxes
          .map(m => `<option value="${escapeHtml(m.id)}"${m.id === current.id ? " selected" : ""}>${name(m)}</option>`)
          .join("")}</select>`
      : `<b>${name(current)}</b>`
  const link = mailboxLink(current)
  const open = link
    ? ` <a class="tiny" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" data-action="open-mailbox">${escapeHtml(t("mailbox.open"))}</a>`
    : ""
  return `${escapeHtml(t("mailbox.label"))} ${picker}${open}`
}

/** What the chosen mailbox allows, with the missing-sort-right notice first. Empty until a mailbox is ready. */
export function renderMailboxRights(state: ScreenState): string {
  if (state.kind !== "ready") return ""
  const gate = state.current.rights.triage
    ? ""
    : issue("warn", "state.noRight.title", "state.noRight.body", connectionsLink(state.connectionsUrl, "state.noRight.action"))
  return `${gate}${renderRights(state.current.rights)}`
}

/** Body of a page: the shell's state, or the empty slot the page fills later. */
export function renderBody(pageId: string, state: ScreenState): string {
  switch (state.kind) {
    case "loading":
      return renderSkeleton()
    case "bridge-error":
      return issue("warn", "state.notMeasured", "state.bridge.body", retryButton())
    case "no-mailbox":
      return issue("calm", "state.noMailbox.title", "state.noMailbox.body", connectionsLink(state.connectionsUrl, "state.noMailbox.action"))
    case "unreachable":
      return issue("warn", "state.unreachable.title", "state.unreachable.body", retryButton())
    case "ready":
      return `${renderMailboxRights(state)}<section class="as-section" data-slot="${escapeHtml(pageId)}">${notMeasured()}</section>`
  }
}
