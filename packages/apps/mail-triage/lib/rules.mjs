/**
 * The single place where triage queries are composed. Everything that needs
 * a query (the rules tool, a screen, an agent) gets it from `composeRules`,
 * so what is shown is what runs.
 *
 * Pure: no file or network access. Dependency-free Node.
 */

export const DEFAULT_CAP = 100

function fail(message) {
  throw new Error(`rules: ${message}`)
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
const isText = (v) => typeof v === "string" && v.trim() !== ""

function textList(value, where) {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isText)) fail(`${where} must be a list of non-empty strings`)
  return value.map((v) => v.trim())
}

function negate(term) {
  const t = term.trim()
  if (t.startsWith("-")) return t
  return /\s/.test(t) ? `-(${t})` : `-${t}`
}

function capFor(settings, id) {
  const caps = isRecord(settings?.caps) ? settings.caps : {}
  const overrides = isRecord(caps.overrides) ? caps.overrides : {}
  const cap = overrides[id] ?? caps.default ?? DEFAULT_CAP
  if (!Number.isInteger(cap) || cap < 1) fail(`the cap for '${id}' must be a positive integer`)
  return cap
}

/**
 * @param {object} rules    contents of rules.json
 * @param {object} [settings] contents of settings.json
 * @returns {{ guard: string, never_file: string[], families: Array<{
 *   id: string, name: string, enabled: boolean, rank: number, action: string,
 *   label_name: string | null, label_id: string | null, guard_applied: boolean, query: string | null, cap: number }> }}
 */
export function composeRules(rules, settings = {}) {
  if (!isRecord(rules)) fail("rules must be an object")
  const guardTerms = textList(rules.guard?.terms, "guard.terms")
  const neverFile = textList(rules.never_file, "never_file")
  const neverFileTerms = neverFile.map(negate).join(" ")
  const guard = [...guardTerms, ...neverFile.map(negate)].join(" ")
  if (guard === "") fail("refusing to compose queries without a guard")

  const families = rules.families
  if (!Array.isArray(families) || families.length === 0) fail("families must be a non-empty list")
  const byId = new Map()
  for (const f of families) {
    if (!isRecord(f) || !isText(f.id)) fail("every family needs an id")
    const id = f.id.trim()
    if (byId.has(id)) fail(`duplicate family id '${id}'`)
    byId.set(id, f)
  }

  const order = textList(rules.order, "order")
  for (const id of order) if (!byId.has(id)) fail(`order names an unknown family '${id}'`)
  if (new Set(order).size !== order.length) fail("order lists a family twice")
  const ranked = [...order, ...families.map((f) => f.id.trim()).filter((id) => !order.includes(id))]

  return {
    guard,
    never_file: neverFile,
    families: ranked.map((id, rank) => {
      const f = byId.get(id)
      const enabled = f.enabled !== false
      if (f.guard !== undefined && typeof f.guard !== "boolean") fail(`guard of '${id}' must be true or false`)
      if (f.label_id !== undefined && f.label_id !== null && !isText(f.label_id)) {
        fail(`label_id of '${id}' must be a non-empty string or null`)
      }
      const guarded = f.guard !== false
      let query = null
      if (enabled) {
        if (!isText(f.query)) fail(`family '${id}' has no query`)
        const senders = textList(f.added_senders, `added_senders of '${id}'`)
        const base = senders.length > 0 ? `(${f.query.trim()}) OR from:(${senders.join(" OR ")})` : f.query.trim()
        // `guard: false` drops only the guard terms: the never-file exclusions
        // always apply, so mail on that list is never filed.
        const suffix = guarded ? guard : neverFileTerms
        query = suffix === "" ? base : `(${base}) ${suffix}`
      }
      return {
        id,
        name: isText(f.name) ? f.name : id,
        enabled,
        rank,
        action: isText(f.action) ? f.action : "label",
        label_name: isText(f.label_name) ? f.label_name : null,
        label_id: isText(f.label_id) ? f.label_id.trim() : null,
        guard_applied: enabled && guarded,
        query,
        cap: capFor(settings, id),
      }
    }),
  }
}
