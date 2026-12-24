import { createDoctype } from "@agentproto/doctype"
import { removedManifestFieldErrors } from "./manifest-fields.js"
import { harnessSchema, workflowFrontmatterSchema } from "./schema.js"
import type { WorkflowDefinition, WorkflowHandle } from "./types.js"

/**
 * Walk every step in a manifest's `steps[]`, including nested `map` / `loop`
 * / `parallel` branch / `branch` arm bodies, and run `visit` on each. The
 * frontmatter zod schema (`schema.ts`) leaves individual step shapes as
 * `z.any()` — this is where kind-specific cross-field rules that DON'T
 * translate to zod cleanly (if/then/allOf in the JSON Schema) actually run.
 */
function walkSteps(steps: unknown, visit: (step: Record<string, unknown>) => void): void {
  if (!Array.isArray(steps)) return
  for (const step of steps) {
    if (step === null || typeof step !== "object") continue
    const s = step as Record<string, unknown>
    visit(s)
    walkSteps(s.steps, visit)
    if (Array.isArray(s.branches)) {
      for (const br of s.branches) walkSteps((br as Record<string, unknown>)?.steps, visit)
    }
  }
}

/**
 * AIP-15 reference implementation of `defineWorkflow`.
 *
 * Built on `createDoctype` so the cross-AIP invariants (id pattern,
 * description length, top-level freeze, "defineWorkflow (AIP-15): …"
 * error prefix) run uniformly with every other AIP defineX.
 *
 * Field-level validation runs the schema-derived zod from
 * `./schema.ts` against the input. Same source of truth as the .md
 * path uses (`parseWorkflowManifest`), so a malformed TS-authored
 * definition fails with the same diagnostic as a malformed manifest.
 * Cross-field rules go in `validate(def)` after the zod check.
 */
export const defineWorkflow = createDoctype<WorkflowDefinition, WorkflowHandle>({
  aip: 15,
  name: "workflow",
  validate(def) {
    const removed = removedManifestFieldErrors(def)
    if (removed.length > 0) {
      throw new Error(`defineWorkflow (AIP-15): ${removed.join("; ")}`)
    }
    const result = workflowFrontmatterSchema.safeParse(def)
    if (!result.success) {
      throw new Error(
        `defineWorkflow (AIP-15): ${result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      )
    }
    // spec-15-specific cross-field rules (if/then/allOf in the JSON
    // Schema) — these don't translate to zod cleanly, so they run here
    // instead. See @agentproto/operator's autonomy=gated rule for the
    // pattern this follows.
    walkSteps((def as { steps?: unknown }).steps, (step) => {
      if (step.kind === "gate") {
        const command = step.command
        if (typeof command !== "string" || command.trim().length === 0) {
          throw new Error(
            `defineWorkflow (AIP-15): gate step '${typeof step.id === "string" ? step.id : "(unid)"}' needs a non-empty 'command'`,
          )
        }
      }
      if (step.optional !== undefined && (step.kind !== "tool" || typeof step.optional !== "boolean")) {
        throw new Error(
          `defineWorkflow (AIP-15): step '${typeof step.id === "string" ? step.id : "(unid)"}' 'optional' must be a boolean and is only valid on a tool step`,
        )
      }
      if (step.kind === "agent" && step.model !== undefined && typeof step.model !== "string") {
        throw new Error(
          `defineWorkflow (AIP-15): agent step '${typeof step.id === "string" ? step.id : "(unid)"}' model must be a string (a run-time selector is only available on the TS-authored runtime step)`,
        )
      }
      // AIP-15 P2: validate the agent-step `harness` block (incl. the
      // `knowledge[]` selectors — bad `mode`, missing `workspace`, unknown
      // fields) with the strict hand-tuned zod from ./schema.ts.
      if (step.kind === "agent" && step.harness !== undefined) {
        const parsed = harnessSchema.safeParse(step.harness)
        if (!parsed.success) {
          throw new Error(
            `defineWorkflow (AIP-15): agent step '${typeof step.id === "string" ? step.id : "(unid)"}' has an invalid harness block — ${parsed.error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; ")}`,
          )
        }
      }
    })
  },
  build(def) {
    // Default build: spread the validated definition into a fresh object.
    // Hand-tune for nested freezing (Object.freeze on arrays/objects) and
    // for fields that need defaults applied — see @agentproto/operator
    // for a reference shape.
    return { ...def } as WorkflowHandle
  },
})
