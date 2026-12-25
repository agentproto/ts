import type { WorkflowHandle } from "@agentproto/workflow"
import { toolIdsByNeed } from "../../tools/workflow-tool-registry.js"

/**
 * The tools a workflow's steps cite that the daemon does not have, split by need at install: `missing` are cited by at least
 * one required step (they refuse the install); a tool only `optional` steps cite is a warning, since the step asks again as it
 * starts and the warning shows a typo.
 */
export function missingWorkflowTools(
  workflow: WorkflowHandle,
  cited: readonly string[],
  isAvailable: (id: string) => boolean,
): { missing: string[]; warnings: string[] } {
  const { optionalOnly } = toolIdsByNeed(workflow)
  const absent = cited.filter(id => !isAvailable(id))
  return {
    missing: absent.filter(id => !optionalOnly.has(id)),
    warnings: absent
      .filter(id => optionalOnly.has(id))
      .map(id => `workflow "${workflow.id}": optional step tool "${id}" is not registered; those steps will report it unavailable until it is`),
  }
}
