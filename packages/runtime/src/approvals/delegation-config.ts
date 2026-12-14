/** The daemon-config source of delegations: `defaults.messaging.grants`. */

import type { Grant } from "@agentproto/policy"

import { getConfigKey, loadConfig, type AgentprotoConfig } from "../config/config.js"
import { evaluateDelegation } from "./delegation.js"
import type { DelegationGrant } from "./engine.js"

/** The grants an operator wrote: `defaults.messaging.grants` of the daemon config. */
export const DELEGATION_GRANTS_CONFIG_KEY = "defaults.messaging.grants"

/** Read per decision, so a revoked or expired grant applies on the next call. */
export function configDelegationResolver(
  loadCfg: () => Promise<AgentprotoConfig> = () => loadConfig(),
): (operator: string, target: string) => Promise<DelegationGrant | undefined> {
  return async (operator, target) => {
    const raw = getConfigKey(await loadCfg(), DELEGATION_GRANTS_CONFIG_KEY)
    return evaluateDelegation(Array.isArray(raw) ? (raw as Grant[]) : [], operator, target)
  }
}
