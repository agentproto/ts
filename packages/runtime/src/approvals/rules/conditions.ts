/**
 * `when` conditions of approval rules (AIP-7, "Conditions on a rule"): a closed grammar over facts the
 * host computes, read with three values. Pure: nothing here computes a fact.
 *
 * `parseWhen` of `@agentproto/decision` is not used: it reads an absent field as false, so `not` would
 * open a rule over a fact nobody could read.
 */

export const FACT_TYPES = {
  "git.branch": "string",
  "git.protected_branch": "boolean",
  "git.push_protected": "boolean",
  "git.head": "string",
  "git.changed_paths": "list",
  "review.verdict": "string",
  "review.head": "string",
  "session.workspace": "string",
  "session.task": "string",
} as const

export type FactName = keyof typeof FACT_TYPES
/** The facts the host read. A fact that is absent, `null` or of another type is unknown. */
export type Facts = Readonly<Partial<Record<FactName, string | boolean | readonly string[] | null>>>

export type Condition =
  | { allOf: Condition[] }
  | { anyOf: Condition[] }
  | { not: Condition }
  | { field: FactName; op: "eq" | "neq" | "contains"; value: string | boolean }

export type Truth = "true" | "false" | "unknown"

/** A host limit: a deeper condition is rejected. */
export const MAX_CONDITION_DEPTH = 16

const REVIEW_VERDICTS: readonly string[] = ["pass", "block", "incomplete"]
const OPS = ["eq", "neq", "contains"] as const

export class MalformedCondition extends Error {}

export function parseCondition(raw: unknown, depth = 1): Condition {
  if (depth > MAX_CONDITION_DEPTH) throw new MalformedCondition(`a condition goes at most ${MAX_CONDITION_DEPTH} deep`)
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new MalformedCondition("a condition is an object")
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && (keys[0] === "allOf" || keys[0] === "anyOf")) {
    const list = record[keys[0]]
    if (!Array.isArray(list) || list.length === 0) throw new MalformedCondition(`${keys[0]} is a non-empty list`)
    const members = list.map(member => parseCondition(member, depth + 1))
    return keys[0] === "allOf" ? { allOf: members } : { anyOf: members }
  }
  if (keys.length === 1 && keys[0] === "not") return { not: parseCondition(record.not, depth + 1) }
  const op = OPS.find(o => Object.hasOwn(record, o))
  if (keys.length !== 2 || !Object.hasOwn(record, "field") || op === undefined) {
    throw new MalformedCondition("a condition is one of allOf, anyOf, not, or a field with one of eq, neq, contains")
  }
  const field = record.field
  if (typeof field !== "string" || !Object.hasOwn(FACT_TYPES, field)) throw new MalformedCondition(`unknown fact ${JSON.stringify(field)}`)
  const fact = field as FactName
  const type = FACT_TYPES[fact]
  const value = record[op]
  const allowed = type === "list" ? op === "contains" : type === "boolean" ? op !== "contains" : true
  if (!allowed) throw new MalformedCondition(`${fact} does not take ${op}`)
  if (typeof value !== (type === "boolean" ? "boolean" : "string")) throw new MalformedCondition(`${fact}: ${op} takes a ${type === "boolean" ? "boolean" : "string"}`)
  if (fact === "review.verdict" && op !== "contains" && !REVIEW_VERDICTS.includes(value as string)) {
    throw new MalformedCondition(`review.verdict is one of ${REVIEW_VERDICTS.join(", ")}`)
  }
  return { field: fact, op, value: value as string | boolean }
}

const truth = (value: boolean): Truth => (value ? "true" : "false")

function leaf(c: Extract<Condition, { field: FactName }>, facts: Facts): Truth {
  const value = Object.hasOwn(facts, c.field) ? facts[c.field] : undefined
  if (value === undefined || value === null) return "unknown"
  const type = FACT_TYPES[c.field]
  if (type === "list") return Array.isArray(value) ? truth(value.includes(c.value as string)) : "unknown"
  if (typeof value !== type) return "unknown"
  if (c.op === "contains") return truth((value as string).includes(c.value as string))
  return truth((value === c.value) === (c.op === "eq"))
}

export function evaluateCondition(c: Condition, facts: Facts): Truth {
  if ("field" in c) return leaf(c, facts)
  if ("not" in c) {
    const inner = evaluateCondition(c.not, facts)
    return inner === "unknown" ? "unknown" : truth(inner === "false")
  }
  const all = "allOf" in c
  const members = (all ? c.allOf : c.anyOf).map(member => evaluateCondition(member, facts))
  // `allOf` is decided by a false member, `anyOf` by a true one; an unknown member leaves it open otherwise.
  const deciding: Truth = all ? "false" : "true"
  if (members.includes(deciding)) return deciding
  return members.includes("unknown") ? "unknown" : all ? "true" : "false"
}

/** The facts that describe the checkout: a part of a compound command may run after they changed. */
export function withoutCheckoutFacts(facts: Facts): Facts {
  return Object.fromEntries(Object.entries(facts).filter(([name]) => !name.startsWith("git.") && !name.startsWith("review.")))
}
