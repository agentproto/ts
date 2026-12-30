/** From an identity, as a channel adapter proved it, to the principals it may act as. */

import type { AccessRegistry, Identity, Person } from "./format.js"

export const PUBLIC_PRINCIPALS: readonly string[] = ["public://authenticated", "public://all"]

export interface ProvedIdentity {
  provider: string
  subject: string
}

export interface ResolvedIdentity {
  principals: readonly string[]
  /** The record of this identity, when a person has it. */
  person?: Person
  record?: Identity
}

export function resolveIdentity(registry: AccessRegistry, identity: ProvedIdentity): ResolvedIdentity {
  for (const person of registry.persons) {
    const record = person.identities.find(i => i.provider === identity.provider && i.subject === identity.subject)
    // A pending identity counts for nothing: it resolves like an unknown one.
    if (!record || record.state === "pending") continue
    // A disabled person resolves to no principal, not even a public one.
    if (person.state === "disabled") return { principals: [], person, record }
    // Hand-added memberships only; no group binding is decided from these yet (see `evaluated.ts`).
    const own =
      record.state === "active"
        ? [`user://${person.id}`, ...registry.groups.filter(g => g.members.includes(`user://${person.id}`)).map(g => g.id)]
        : []
    return { principals: [...own, ...PUBLIC_PRINCIPALS], person, record }
  }
  return { principals: PUBLIC_PRINCIPALS }
}
