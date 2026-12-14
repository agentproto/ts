/**
 * The replayable part of a session's original spawn request.
 *
 * A handoff respawns a session on another harness. Instead of a hand-kept
 * list of fields to copy, the request that created the session is stored on
 * its descriptor (`meta.spawnRequest`, JSON) and replayed onto the
 * successor; only the axes the handoff overrides (harness, model, access)
 * change.
 */
import type { SessionDescriptor } from "../sessions/contract.js"
import type { SpawnAgentSessionInput } from "../spawn/session-spawn.js"

export const SPAWN_REQUEST_META_KEY = "spawnRequest"

/** Spawn input fields that bound what a session may do, and that no other
 *  descriptor field records in a replayable form. */
export const REPLAYED_SPAWN_FIELDS = [
  "skills",
  "secrets",
  "modelPolicy",
  "allowTools",
  "importToolFilters",
  "contextSettings",
  "costBudget",
  "maxCostUsd",
  "restartPolicy",
  "orchestrator",
] as const satisfies readonly (keyof SpawnAgentSessionInput)[]

export type ReplayedSpawnFields = Partial<Pick<SpawnAgentSessionInput, (typeof REPLAYED_SPAWN_FIELDS)[number]>>

/** JSON of the replayable fields of `input`, or undefined when it sets none. */
export function snapshotSpawnRequest(input: SpawnAgentSessionInput): string | undefined {
  const picked: Record<string, unknown> = {}
  for (const key of REPLAYED_SPAWN_FIELDS) {
    if (input[key] !== undefined) picked[key] = input[key]
  }
  return Object.keys(picked).length > 0 ? JSON.stringify(picked) : undefined
}

/** Store the request snapshot on a freshly spawned session. Best effort: a
 *  registry that cannot take it never fails the spawn. */
export function recordSpawnRequest<R extends { ok: boolean }>(
  registry: { mergeMeta?: (id: string, patch: Record<string, string>) => unknown },
  input: SpawnAgentSessionInput,
  result: R,
): R {
  const descriptor = (result as { descriptor?: { id?: string } }).descriptor
  // A deduped spawn returns the ORIGINAL session: its snapshot stays.
  if (!result.ok || (result as { deduped?: boolean }).deduped || !descriptor?.id || typeof registry.mergeMeta !== "function") return result
  const snapshot = snapshotSpawnRequest(input)
  if (snapshot === undefined) return result
  try {
    registry.mergeMeta(descriptor.id, { [SPAWN_REQUEST_META_KEY]: snapshot })
  } catch {
    // best effort
  }
  return result
}

/** The fields to replay onto a successor of `prev`: the stored request, with
 *  the resolved descriptor values filling what an older row never stored. */
export function replayableSpawnFields(prev: SessionDescriptor): ReplayedSpawnFields {
  let stored: Record<string, unknown> = {}
  const raw = prev.meta?.[SPAWN_REQUEST_META_KEY]
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>
    } catch {
      // unreadable snapshot: fall back to the descriptor
    }
  }
  const out: Record<string, unknown> = {}
  for (const key of REPLAYED_SPAWN_FIELDS) if (stored[key] !== undefined) out[key] = stored[key]
  // The resolved skill list (explicit ∪ config defaults ∪ bundles) is what the
  // source actually ran with: it wins over the raw request.
  if (prev.skills !== undefined) out.skills = prev.skills
  if (out.modelPolicy === undefined && prev.modelPolicy !== undefined) out.modelPolicy = prev.modelPolicy
  if (out.restartPolicy === undefined && prev.restartPolicy !== undefined) out.restartPolicy = prev.restartPolicy
  return out as ReplayedSpawnFields
}

/** Why `prev` cannot be handed off by respawning on the host, or undefined.
 *  Sandbox, browser and cloud sessions live outside this daemon's host. */
export function handoffUnsupportedReason(prev: SessionDescriptor): string | undefined {
  const kind =
    prev.sandboxId || prev.sandboxProvider || prev.sandboxReattach || prev.placement
      ? "sandbox"
      : prev.browserAdapterId || prev.browserBaseUrl
        ? "browser"
        : prev.meta?.cloud
          ? "cloud"
          : undefined
  if (!kind) return undefined
  return (
    `${prev.id} is a ${kind} session: a handoff would respawn it on the host and drop its ${kind} boundary. ` +
    `Use \`agentproto sessions migrate ${prev.id}\` instead.`
  )
}
