import { compileRecallPattern } from "./recall-pattern.js"
import { memoryFrontmatterSchema } from "./schema.js"
import type { MemoryIssue, MemoryRecall } from "./types.js"

const recallSchema = memoryFrontmatterSchema.def.left.shape.recall.unwrap()

/**
 * Everything that makes a `recall` value invalid: the schema, the `check`
 * needs `outgoing` condition the codegen cannot express, and the pattern
 * dialect (rule 38). Empty when it is valid. It says nothing about the
 * item's type or trust.
 */
export function recallIssues(recall: unknown): MemoryIssue[] {
  const parsed = recallSchema.safeParse(recall)
  const schemaIssues = (parsed.error?.issues ?? []).filter(
    (issue) => !(issue.code === "too_big" && fitsInCodePoints(recall, issue.path, Number(issue.maximum))),
  )
  if (schemaIssues.length > 0) {
    return schemaIssues.map((issue) => ({
      path: ["recall", ...issue.path.map(String)].join("."),
      message: issue.code === "unrecognized_keys" ? `unknown field: ${issue.keys.join(", ")}` : issue.message,
      rule: "schema",
    }))
  }
  const issues: MemoryIssue[] = []
  // Valid from here on, though `parsed` has no data if a long pattern was let through.
  const { moments, match, check } = recall as MemoryRecall
  if (check && !moments.includes("outgoing")) {
    issues.push({ path: "recall.check", message: "needs the 'outgoing' moment", rule: "rule-38" })
  }
  for (const [path, patterns] of [
    ["recall.match", match ?? []],
    ["recall.check.forbid", check?.forbid ?? []],
  ] as const) {
    for (const [i, pattern] of patterns.entries()) {
      try {
        compileRecallPattern(pattern)
      } catch (err) {
        issues.push({ path: `${path}.${i}`, message: (err as Error).message, rule: "rule-38" })
      }
    }
  }
  return issues
}

/**
 * The schema's `maxLength` counts code points; the generated `max()` counts
 * UTF-16 units, so it refuses some strings the schema allows.
 */
function fitsInCodePoints(root: unknown, path: readonly PropertyKey[], maximum: number): boolean {
  const value = path.reduce<unknown>((v, key) => (v as Record<PropertyKey, unknown>)[key], root)
  return typeof value === "string" && [...value].length <= maximum
}
