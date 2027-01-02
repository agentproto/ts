/**
 * Agents page: the agents of the manifest, the main one first, with their
 * bounds, default model and daemon tools; then the agreement rule in force
 * for each tool of the app, read only. Pure renderer: data in, HTML out.
 */
import { escapeHtml } from "@agentproto/app-shell"
import { agentsMainFirst, type AppManifest, type ManifestAgent, type ManifestTool } from "../manifest.js"
import { t, type StringKey } from "../strings/index.js"
import { notMeasured } from "./history.js"

/** The modes pinned on this host per tool id; "error" when they could not be read. */
export type ModesState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; modes: Record<string, string> }

const back = () => `<p><a href="#/more" data-action="back-more">${escapeHtml(t("agents.back"))}</a></p>`

function list(items: string[], none: StringKey, slot: string): string {
  if (items.length === 0) return `<p class="muted" data-slot="${slot}">${escapeHtml(t(none))}</p>`
  return `<ul data-slot="${slot}">${items.map(i => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`
}

function agentCard(agent: ManifestAgent, main: boolean): string {
  const tag = main ? ` <span class="tag pass" data-slot="main">${escapeHtml(t("agents.main"))}</span>` : ""
  const model = agent.model ? `<code>${escapeHtml(agent.model)}</code>` : escapeHtml(t("agents.model.none"))
  const workflows = agent.workflows.length === 0 ? "" : `<h5>${escapeHtml(t("agents.workflows"))}</h5>${list(agent.workflows, "agents.tools.none", "agent-workflows")}`
  return `<article class="as-card" data-agent="${escapeHtml(agent.id)}"${main ? ' data-main="true"' : ""}><h4><code>${escapeHtml(agent.id)}</code>${tag}</h4><p>${escapeHtml(agent.description)}</p><p data-slot="model">${escapeHtml(t("agents.model"))}: ${model}</p><h5>${escapeHtml(t("agents.boundaries"))}</h5>${list(agent.boundaries, "agents.model.none", "boundaries")}<h5>${escapeHtml(t("agents.tools"))}</h5>${list(agent.tools, "agents.tools.none", "tools")}${workflows}</article>`
}

const MODES = ["auto", "approve", "bypass"] as const

function modeWords(mode: string): string {
  return (MODES as readonly string[]).includes(mode) ? t(`agents.rules.mode.${mode}` as StringKey) : mode
}

function ruleCell(tool: ManifestTool, modes: ModesState): string {
  if (modes.kind === "loading") return `<span class="muted">${escapeHtml(t("state.loading"))}</span>`
  if (modes.kind === "error") return notMeasured()
  const pinned = modes.modes[tool.id]
  const mode = pinned ?? tool.approval
  if (!mode) return notMeasured()
  const source = t(pinned ? "agents.rules.source.host" : "agents.rules.source.tool")
  return `<span data-mode="${escapeHtml(mode)}">${escapeHtml(modeWords(mode))}</span> <small class="muted">(${escapeHtml(source)})</small>`
}

function accessWords(access: string | null): string {
  if (access === "read" || access === "write" || access === "approve") return t(`agents.access.${access}` as StringKey)
  return access ?? ""
}

function rulesTable(tools: ManifestTool[], modes: ModesState): string {
  const head = `<thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">${escapeHtml(t("agents.rules.tool"))}</th><th role="columnheader" scope="col">${escapeHtml(t("agents.rules.access"))}</th><th role="columnheader" scope="col">${escapeHtml(t("agents.rules.inForce"))}</th></tr></thead>`
  const body = tools
    .map(tool => `<tr role="row" data-tool="${escapeHtml(tool.id)}"><th role="rowheader" scope="row"><code>${escapeHtml(tool.name)}</code></th><td role="cell" data-label="${escapeHtml(t("agents.rules.access"))}">${escapeHtml(accessWords(tool.access))}</td><td role="cell" data-slot="rule" data-label="${escapeHtml(t("agents.rules.inForce"))}">${ruleCell(tool, modes)}</td></tr>`)
    .join("")
  return `<table class="as-table" data-slot="agreement-rules" role="table">${head}<tbody role="rowgroup">${body}</tbody></table>`
}

export function renderAgents(manifest: AppManifest, modes: ModesState): string {
  const cards = agentsMainFirst(manifest).map(a => agentCard(a, a.id === manifest.main)).join("")
  return `<section class="as-section" data-slot="agents">${back()}<p class="muted">${escapeHtml(t("agents.intro"))}</p>${cards}<h3>${escapeHtml(t("agents.rules.title"))}</h3><p class="muted">${escapeHtml(t("agents.rules.intro"))}</p>${rulesTable(manifest.tools, modes)}</section>`
}
