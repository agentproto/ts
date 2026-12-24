/** What a restarted row takes over from the one it replaces: its names, its operator and the grants written on it (moved out of `restart-core.ts`, unchanged). */
import type { SessionDescriptor, SessionsRegistry } from "../sessions/contract.js"

export function carryRestartedFields(registry: SessionsRegistry, prev: SessionDescriptor, id: string): void {
  registry.inheritDisplayName(id, prev)
  if (prev.operatorLabel) registry.setOperatorLabel(id, prev.operatorLabel)
  if (prev.labelAddressing) registry.setLabelAddressing(id, prev.labelAddressing)
  if (prev.operator) registry.setOperator(id, prev.operator, prev.operatorDigest, prev.operatorProved)
  if (prev.toolDenyGrants || prev.inheritedToolDenyGrants) registry.setToolDenyGrants(id, prev.toolDenyGrants, prev.inheritedToolDenyGrants)
  if (prev.exposedToolOptIn) registry.setExposedToolOptIn(id, prev.exposedToolOptIn)
}
