/**
 * Which model each conformance lane drives. The single source is
 * ./model-lists.json, written as AIP-43 saved selectors of family "model"
 * (the document the reference implementation keeps in
 * ~/.agentproto/model-lists.json): one selector `conformance-<lane>` per lane,
 * `ids[0]` the lane's model, `ids[1]` its live-switch model. A repo variable
 * can override a lane for one run (the workflow passes
 * CONFORMANCE_MODEL_<LANE> and CONFORMANCE_ALT_MODEL_<LANE>, empty when
 * unset). Nothing else in the suite names a model.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const MODEL_LISTS_FILE = join(dirname(fileURLToPath(import.meta.url)), "model-lists.json")
export const ZERO_COST_SELECTOR = "conformance-zero-cost"

const SELECTOR_ID = /^[a-z0-9][a-z0-9-]{0,62}$/

/** Read the file and check the AIP-43 Selector fields this suite relies on. Throws. */
export function loadModelLists(file = MODEL_LISTS_FILE) {
  const doc = JSON.parse(readFileSync(file, "utf8"))
  if (!doc || !Array.isArray(doc.lists)) throw new Error(`${file}: "lists" must be an array of selectors`)
  const seen = new Set()
  for (const sel of doc.lists) {
    if (!sel || !SELECTOR_ID.test(sel.id ?? "")) throw new Error(`${file}: a selector id must match ${SELECTOR_ID}`)
    if (seen.has(sel.id)) throw new Error(`${file}: duplicate selector ${sel.id}`)
    seen.add(sel.id)
    if (sel.family !== "model") throw new Error(`${file}: selector ${sel.id} must have family "model"`)
    if (sel.ids != null && (!Array.isArray(sel.ids) || sel.ids.some((i) => typeof i !== "string" || i.length === 0))) throw new Error(`${file}: selector ${sel.id} "ids" must be non-empty strings`)
  }
  return doc
}

/** The env var suffix of a lane: opencode -> OPENCODE, claude-code -> CLAUDE_CODE. */
export const laneEnvKey = (lane) => lane.toUpperCase().replace(/[^A-Z0-9]/g, "_")

/** `{ model, altModel }` for a lane: the override from `env` first, else the lane's selector pins. Pure given `doc`. */
export function laneModels(lane, env = {}, doc = loadModelLists()) {
  const sel = doc.lists.find((l) => l.id === `conformance-${lane}`)
  const key = laneEnvKey(lane)
  const model = env[`CONFORMANCE_MODEL_${key}`] || sel?.ids?.[0]
  if (!model) throw new Error(`no model for lane ${lane}: add selector conformance-${lane} with ids to model-lists.json`)
  return { model, altModel: env[`CONFORMANCE_ALT_MODEL_${key}`] || sel?.ids?.[1] || null }
}

/**
 * The manual zero-cost run: the catalog clause of the `conformance-zero-cost`
 * selector. Only the `price:zero` tag (the AIP-43 model-family convention) is
 * understood; the run asks the catalog, so no id is listed here. Throws on any
 * other clause rather than guessing what it meant.
 */
export function zeroCostClause(doc = loadModelLists()) {
  const sel = doc.lists.find((l) => l.id === ZERO_COST_SELECTOR)
  const clauses = sel?.include ?? []
  if (clauses.length !== 1 || clauses[0].kind !== "tag" || clauses[0].value !== "price:zero") {
    throw new Error(`selector ${ZERO_COST_SELECTOR} must be exactly one { kind: "tag", value: "price:zero" } clause`)
  }
  return clauses[0]
}
