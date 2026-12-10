import type { Egress } from "@agentproto/secrets/v2"

/** The daemon's rule format (snake_case). */
export interface DaemonRule {
  allowed_origins: string[]
  methods?: string[]
  path_prefixes?: string[]
  locations: Array<{ type: "header"; name: string; scheme: string; user?: string }>
  max_occurrences: number
  allow_private?: boolean
}

/** secrets/v2 `egress` -> daemon rule. maxOccurrences is fixed at 1 in v2. */
export function egressToRule(e: Egress): DaemonRule {
  return {
    allowed_origins: [...e.origins],
    ...(e.methods?.length ? { methods: [...e.methods] } : {}),
    ...(e.paths?.length ? { path_prefixes: [...e.paths] } : {}),
    locations: (e.locations ?? []).map((l) => ({
      type: "header" as const,
      name: l.name,
      scheme: l.scheme,
      ...(l.user ? { user: l.user } : {}),
    })),
    max_occurrences: 1,
    ...(e.allowPrivate ? { allow_private: true } : {}),
  }
}
