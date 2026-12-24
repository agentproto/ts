/**
 * Who a session is, for the rules, when its descriptor does not exist yet: a launch computes its native lines BEFORE the adapter
 * starts, and the descriptor is only registered after. The identity is therefore given to `startSession` by the code that launches,
 * built once from the same fields that the descriptor is then written with (never from the environment, which the agent or the
 * caller can provide). It is read exactly as the descriptor's fields are (`attestedIdentityOf`).
 */

export interface LaunchIdentity {
  /** The operator ref the session is launched with. Absent: the session has none (it is not identified by the rules). */
  operator?: string
  /** Whether the launch proved that operator. Only meaningful with `operator`. */
  operatorProved?: boolean
  /** The session that launches this one: its own identity is read from the registry. */
  parentSessionId?: string
  /** The session the daemon attested started this one, kept apart from the lineage (a detached spawn has no parent). */
  launchedBySessionId?: string
}

/** The identity fields of a launch, in the one shape both the descriptor and the native lines are written from. */
export function launchIdentityOf(src: { operator?: string | undefined; operatorProved?: unknown; parentSessionId?: string | undefined; launchedBySessionId?: string | undefined }): LaunchIdentity {
  return {
    ...(src.operator ? { operator: src.operator, operatorProved: src.operatorProved === true } : {}),
    ...(src.parentSessionId ? { parentSessionId: src.parentSessionId } : {}),
    ...(src.launchedBySessionId ? { launchedBySessionId: src.launchedBySessionId } : {}),
  }
}
