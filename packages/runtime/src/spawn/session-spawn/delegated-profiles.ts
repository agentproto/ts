/**
 * CREDENTIAL RELAY allowlist: the host profiles a box session's NESTED spawns may bill.
 * Only an orchestrator that can reach `agent_start` gets one: its own resolved profile,
 * the operator's shared profiles and an explicit `access.delegateProfileRefs`.
 */
export function delegatedProfileRefsFor(input: {
  orchestrator: boolean | { tools?: readonly string[] } | undefined
  ownProfileRef: string | undefined
  sharedProfiles: readonly string[] | undefined
  delegateProfileRefs: readonly string[] | undefined
}): string[] {
  const o = input.orchestrator
  const reachesAgentStart =
    o === true || (typeof o === "object" && (o.tools === undefined || o.tools.includes("agent_start")))
  if (!reachesAgentStart) return []
  const refs: string[] = []
  for (const ref of [input.ownProfileRef, ...(input.sharedProfiles ?? []), ...(input.delegateProfileRefs ?? [])]) {
    if (ref !== undefined && ref !== "" && !refs.includes(ref)) refs.push(ref)
  }
  return refs
}
