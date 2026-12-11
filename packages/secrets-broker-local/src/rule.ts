import { BrokerError } from "@agentproto/secrets/broker"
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
  // Sealed import is inject-only: refuse shapes this adapter would otherwise drop silently.
  const unsupported: string[] = []
  if (e.mode === "sign" || e.sign) unsupported.push("sign")
  if (e.parts?.length) unsupported.push("parts")
  if (e.fake?.form === "placeholder") unsupported.push("fake.form=placeholder")
  // A declared human-approval gate cannot be carried by this adapter: refuse rather than downgrade it.
  if (e.approval) unsupported.push("approval")
  // `fake.form: "format-preserving"` is the daemon's only fake shape, so it needs no mapping.
  if (unsupported.length) {
    throw new BrokerError("invalid_argument", `importSealed supports inject rules only (unsupported: ${unsupported.join(", ")})`)
  }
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
