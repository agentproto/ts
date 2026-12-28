/** "Rules", read only: shows what `mailtriage.rules.get` returned, nothing recomposed. */
import { escapeHtml } from "@agentproto/app-shell"
import type { RuleFamily, RulesView } from "../mail.js"
import { t } from "../strings/index.js"
import { renderSkeleton } from "../view.js"

export type RulesState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; rules: RulesView }

function family(f: RuleFamily): string {
  const query = f.query === null ? `<span class="muted">${escapeHtml(t("rules.family.off"))}</span>` : `<code data-slot="query">${escapeHtml(f.query)}</code>`
  const label = f.labelName === null ? escapeHtml(t("rules.family.noLabel")) : escapeHtml(f.labelName)
  // The ordered list numbers the families; repeating the number here printed it twice.
  return `<li class="as-field" data-family="${escapeHtml(f.id)}" data-enabled="${f.enabled}"><b>${escapeHtml(f.name)}</b>
<dl><dt>${escapeHtml(t("rules.family.label"))}</dt><dd data-slot="label">${label}</dd>
<dt>${escapeHtml(t("rules.family.query"))}</dt><dd>${query}</dd>
<dt>${escapeHtml(t("rules.family.action"))}</dt><dd data-slot="action">${escapeHtml(f.action)}</dd>
<dt>${escapeHtml(t("rules.family.cap"))}</dt><dd data-slot="cap">${f.cap}</dd>
<dt>${escapeHtml(t("rules.family.week"))}</dt><dd><span class="muted" data-measure="none">${escapeHtml(t("state.notMeasured"))}</span></dd></dl></li>`
}

export function renderRules(state: RulesState): string {
  if (state.kind === "loading") return renderSkeleton()
  if (state.kind === "error") {
    return `<div class="as-issue as-issue--warn" data-state="rules.error.title"><div class="as-copy"><strong>${escapeHtml(t("rules.error.title"))}</strong><small>${escapeHtml(t("rules.error.body"))}</small><div class="as-actions"><button type="button" class="btn" data-action="retry">${escapeHtml(t("state.retry"))}</button></div></div></div>`
  }
  const { rules } = state
  const never = rules.neverFile.length === 0 ? `<p class="muted">${escapeHtml(t("rules.never.empty"))}</p>` : `<ul data-slot="never-file">${rules.neverFile.map(n => `<li><code>${escapeHtml(n)}</code></li>`).join("")}</ul>`
  return `<section class="as-section" data-slot="rules"><p class="muted">${escapeHtml(t("rules.intro"))}</p>
<ol data-slot="families">${rules.families.map(family).join("")}</ol>
<h3>${escapeHtml(t("rules.never.title"))}</h3>${never}
<h3>${escapeHtml(t("rules.guard.title"))}</h3><p class="muted">${escapeHtml(t("rules.guard.help"))}</p><code data-slot="guard">${escapeHtml(rules.guard)}</code></section>`
}
