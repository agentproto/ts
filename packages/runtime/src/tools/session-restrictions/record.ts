import { DELEGATION_TOOL_NAMES } from "../../orchestration/role.js"
import type { SessionToolRestrictions } from "./types.js"

/** The restrictions a spawn records, or undefined when it decided none. Pure. */
export function sessionRestrictionsFor(input: {
  delegationDenied: boolean
  allowTools?: readonly string[] | undefined
  profile?: string | undefined
}): SessionToolRestrictions | undefined {
  const out: SessionToolRestrictions = {
    ...(input.delegationDenied ? { denyTools: [...DELEGATION_TOOL_NAMES] } : {}),
    ...(input.allowTools && input.allowTools.length > 0 ? { allowTools: [...input.allowTools] } : {}),
    ...(input.profile ? { profile: input.profile } : {}),
  }
  return Object.keys(out).length > 0 ? out : undefined
}
