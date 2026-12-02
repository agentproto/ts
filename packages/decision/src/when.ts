/**
 * The `when` condition language: leaves `{field, eq | neq | gte | lte | lt |
 * gt | contains}` and combinators `allOf`, `anyOf`, `not`, evaluated over a
 * NESTED evidence object (`field: "enemy.dx"` reads `{enemy: {dx}}`).
 *
 * The schema is strict at every level: an unknown key is an error, never
 * silently dropped (a `phase` key beside `allOf` would otherwise vanish and
 * the rule would fire everywhere). Browser-safe: zod only.
 */

import { z } from "zod"

export type DecisionWhen =
  | { readonly allOf: readonly DecisionWhen[] }
  | { readonly anyOf: readonly DecisionWhen[] }
  | { readonly not: DecisionWhen }
  | { readonly field: string; readonly eq: string | number | boolean }
  | { readonly field: string; readonly neq: string | number | boolean }
  | { readonly field: string; readonly gte: number }
  | { readonly field: string; readonly lte: number }
  | { readonly field: string; readonly lt: number }
  | { readonly field: string; readonly gt: number }
  | { readonly field: string; readonly contains: string | number | boolean }

const scalarSchema = z.union([z.string(), z.number(), z.boolean()])
const fieldSchema = z.string().min(1)

export const whenSchema: z.ZodType<DecisionWhen> = z.lazy(() =>
  z.union([
    z.strictObject({ allOf: z.array(whenSchema).min(1) }),
    z.strictObject({ anyOf: z.array(whenSchema).min(1) }),
    z.strictObject({ not: whenSchema }),
    z.strictObject({ field: fieldSchema, eq: scalarSchema }),
    z.strictObject({ field: fieldSchema, neq: scalarSchema }),
    z.strictObject({ field: fieldSchema, gte: z.number() }),
    z.strictObject({ field: fieldSchema, lte: z.number() }),
    z.strictObject({ field: fieldSchema, lt: z.number() }),
    z.strictObject({ field: fieldSchema, gt: z.number() }),
    z.strictObject({ field: fieldSchema, contains: scalarSchema }),
  ]),
)

export type WhenParse =
  | { readonly ok: true; readonly when: DecisionWhen }
  | { readonly ok: false; readonly errors: readonly string[] }

/** Validate an untrusted `when`. Never throws. */
export function parseWhen(value: unknown): WhenParse {
  const r = whenSchema.safeParse(value)
  if (r.success) return { ok: true, when: r.data }
  return {
    ok: false,
    errors: r.error.issues.map(i => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message)),
  }
}

/** Resolve a dotted path over nested objects. */
export function getAtPath(root: unknown, path: string): unknown {
  let cur: unknown = root
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

export function evaluateWhen(when: DecisionWhen, evidence: Record<string, unknown>): boolean {
  if ("allOf" in when) return when.allOf.every(w => evaluateWhen(w, evidence))
  if ("anyOf" in when) return when.anyOf.some(w => evaluateWhen(w, evidence))
  if ("not" in when) return !evaluateWhen(when.not, evidence)
  // Leaf: a missing field never satisfies a positive comparison. `neq` is
  // also false on a missing field: absence is not a difference.
  const value = getAtPath(evidence, when.field)
  if (value === undefined) return false
  if ("eq" in when) return value === when.eq
  if ("neq" in when) return value !== when.neq
  if ("gte" in when) return isNum(value) && value >= when.gte
  if ("lte" in when) return isNum(value) && value <= when.lte
  if ("lt" in when) return isNum(value) && value < when.lt
  if ("gt" in when) return isNum(value) && value > when.gt
  if ("contains" in when) {
    if (Array.isArray(value)) return value.includes(when.contains)
    if (typeof value === "string" && typeof when.contains === "string") return value.includes(when.contains)
    return false
  }
  return false
}
