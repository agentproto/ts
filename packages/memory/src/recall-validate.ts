import { compileRecallPattern } from "./recall-pattern.js"
import { memoryFrontmatterSchema } from "./schema.js"
import type { MemoryIssue } from "./types.js"

const recallSchema = memoryFrontmatterSchema.def.left.shape.recall.unwrap()

/**
 * Everything that makes a `recall` value invalid: the schema, the `check`
 * needs `outgoing` condition the codegen cannot express, and the pattern
 * dialect (rule 38). Empty when it is valid. It says nothing about the
 * item's type or trust.
 */
export function recallIssues(recall: unknown): MemoryIssue[] {
  const parsed = recallSchema.safeParse(recall)
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      path: ["recall", ...issue.path.map(String)].join("."),
      message: issue.code === "unrecognized_keys" ? `unknown field: ${issue.keys.join(", ")}` : issue.message,
      rule: "schema",
    }))
  }
  const issues: MemoryIssue[] = []
  const { moments, match, check } = parsed.data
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
