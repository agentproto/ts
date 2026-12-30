/**
 * For tests that drive the registry directly and mean "the operator did this":
 * without a proven request a prompt that names no sender is of unknown origin.
 */

import { runWithProof } from "../../operator-proof/context.js"
import type { SessionsRegistry } from "../../sessions/sessions.js"

export function operatorCalls<T extends SessionsRegistry>(registry: T): T {
  const asOperator = <R>(fn: () => R) => runWithProof({ current: () => ({ kind: "operator" }) }, fn)
  const send = registry.sendPrompt.bind(registry)
  const enqueue = registry.enqueuePrompt.bind(registry)
  registry.sendPrompt = (...args) => asOperator(() => send(...args))
  registry.enqueuePrompt = (...args) => asOperator(() => enqueue(...args))
  return registry
}
