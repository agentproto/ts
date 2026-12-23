/** The daemon-config source of delegations: `approvals.grants`. */

import type { Grant } from "@agentproto/policy"

import { getConfigKey, loadConfig, type AgentprotoConfig } from "../config/config.js"
import { APPROVAL_GRANTS_CONFIG_KEY } from "./grants-config.js"
import { evaluateDelegation, evaluateDelegationHolders } from "./delegation.js"
import type { DelegationGrant } from "./engine.js"



/** Read per decision, so a revoked or expired grant applies on the next call. */
export function configDelegationResolver(
  loadCfg: () => Promise<AgentprotoConfig> = () => loadConfig(),
): (operator: string, target: string) => Promise<DelegationGrant | undefined> {
  return async (operator, target) => {
    const raw = getConfigKey(await loadCfg(), APPROVAL_GRANTS_CONFIG_KEY)
    return evaluateDelegation(Array.isArray(raw) ? (raw as Grant[]) : [], operator, target)
  }
}

/** The operators holding a valid delegation over every one of `targets`, read per call from the live grants. */
export function configDelegationHolders(
  loadCfg: () => Promise<AgentprotoConfig> = () => loadConfig(),
): (targets: readonly string[]) => Promise<Array<{ operator: string; until?: number }>> {
  return async targets => {
    const raw = getConfigKey(await loadCfg(), APPROVAL_GRANTS_CONFIG_KEY)
    return evaluateDelegationHolders(Array.isArray(raw) ? (raw as Grant[]) : [], targets)
  }
}
