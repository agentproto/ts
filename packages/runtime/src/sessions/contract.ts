/**
 * Leaf values of the sessions registry contract (`../sessions.ts`):
 * constants, session id minting, per-session paths and pure helpers that
 * importers need without loading the registry implementation.
 * `../sessions.ts` re-exports everything here.
 */

import type { SessionDescriptor } from "./descriptor.js"
import type { SessionsRegistry } from "./types.js"
import { agentprotoHome } from "../agentproto-home.js"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"

// Session environment constants, registry errors and resume rules, declared in their own
// leaf modules, re-exported so the contract's values have one import path.
export {
  ADDITIONAL_READ_PATHS_ENV,
  APP_AGENT_META_KEY,
  APP_CALLER_SESSION_ENV,
  APP_DATA_DIR_ENV,
  APP_DATA_DIR_META_KEY,
  APP_ID_ENV,
  CALLER_SESSION_ID_HEADER,
  PARENT_SESSION_ID_ENV,
  SESSION_ID_ENV,
  WORKSPACE_SLUG_ENV,
} from "./env.js"
export { SessionNotAliveError, SessionRetiredError, SessionUnknownError, retiredErrorWire } from "./errors.js"
export {
  INTERRUPTED_PENDING_BOOT,
  MAX_RESUME_ATTEMPTS,
  ResumeDisabledError,
  SANDBOX_GONE_DEFAULT_RESTART_POLICY,
  canResume,
  isProviderBoxSession,
  isResumable,
} from "../lifecycle/resume.js"
// The type contract, so one declaration can import values and types together.
export type * from "./types.js"
export { sandboxEcho, withSandboxEcho } from "./sandbox-echo.js"

export const SESSIONS_FILE_PATH = (): string =>
  resolve(agentprotoHome(), "sessions.json")

/** Mint a session id in the registry's own format. Exported so a spawner
 *  (session-spawn.ts) can pre-generate one BEFORE the child session starts —
 *  e.g. to bake it into the child's own MCP callback URL as `callerSessionId`
 *  — and hand it in via `SpawnAgentInput.id` / `SpawnSessionInput.id`. */
export function mintSessionId(): string {
  return `sess_${randomUUID().slice(0, 8)}`
}

export function spawnedSessionIdentity(id: string, hostGrantFingerprint?: string): { id: string; hostGrantFingerprint?: string } {
  return { id, ...(hostGrantFingerprint ? { hostGrantFingerprint } : {}) }
}

/**
 * Canonical persistent location for a session's isolated adapter-config dir
 * (`SessionDescriptor.adapterConfigDir` / `startSession({ configDir })`).
 * Keyed by session id — the FIRST id in a restart lineage, since restarts
 * carry the recorded path forward instead of re-deriving it (a restarted
 * session has a fresh id but must keep pointing at the dir holding the
 * provider's conversation store). Sibling of the per-session transcript
 * dirs (`~/.agentproto/sessions/<id>/`) but under its own root so session
 * GC/archival never rips a live lineage's resume store out from under it.
 * The dirs themselves are kept (they hold the resume store); the periodic
 * adapter-cache sweep (`adapter-config-retention.ts`) deletes the cache
 * content a dead lineage's dir lists in its session cache manifest.
 */
export function adapterConfigDirFor(sessionId: string): string {
  return resolve(agentprotoHome(), "adapter-config", sessionId)
}

/** The session's canonical human handle: the {@link SessionDescriptor.slug}
 *  when present, else the deprecated legacy {@link SessionDescriptor.name} it
 *  replaced. Never the display `label`/`title` — those are not addressable.
 *  Mirrors the `slug ?? name` fallback the shared resolver (`session-ref.ts`)
 *  applies, so `findByIdOrName`/`resolveSessionRef` accept a legacy row's
 *  `name` even before backfill (or for a row backfill skipped). */
export function getSlug(
  desc: Pick<SessionDescriptor, "slug" | "name">,
): string | undefined {
  return desc.slug ?? desc.name
}

/** Bound on how long `enqueuePrompt({interrupt: true})` waits for a
 *  cancelled turn to actually settle (busy → false) before giving up.
 *
 *  This is NOT the "a few event-loop turns" happy path — ACP's
 *  `session/cancel` is a fire-and-forget notification (resolves on
 *  stdin flush, before the adapter has even seen it), and a genuinely
 *  wedged mid-tool-call turn (the case this bound exists for) can take
 *  the adapter's own full force-cancel grace period plus a stdio
 *  round-trip to actually yield. Exported so tests assert against the
 *  real value instead of a hardcoded duplicate. */
export const INTERRUPT_SETTLE_TIMEOUT_MS = 60_000

/** The line `runAgentTurn` prepends to a prompt delivered by interrupting
 *  the previous turn — tells the MODEL the cancellation was mechanical, not
 *  a stop. `origin` is a `promptOriginLabel` ("user", "agent <id>", ...). */
export function interruptDeliveryNotice(origin: string): string {
  return (
    `[agentproto] Your previous turn was interrupted to deliver this message immediately (from ${origin}). ` +
    "This is NOT a stop request: resume your work after handling it."
  )
}

/** `RecordOpenedPrInput.adapter` for PRs the reconciler merely saw MENTIONED
 *  in a session's output — provenance only, not proof the session created
 *  it, so sentinel auto-link skips it. */
export const OUTPUT_SCAN_ADAPTER = "output-scan"

/** Pure pinned-order assignment behind `registry.reorderPinned` — split out
 *  so the ordering is unit-testable without a registry. `pinned` is every
 *  currently-pinned descriptor (any order); `ids` is the requested new
 *  order. Listed ids get positions 0..n-1 in the given order; unlisted
 *  pinned sessions keep their relative order and are placed after, with
 *  legacy rows (no `pinnedOrder`) sorting by `startedAt` asc then id after
 *  every ordered row. The caller validates existence/pinnedness/duplicates
 *  and applies the returned map to the descriptors. */
export function computePinnedOrder(
  pinned: readonly SessionDescriptor[],
  ids: readonly string[],
): Map<string, number> {
  const order = new Map<string, number>()
  ids.forEach((id, i) => order.set(id, i))
  const unlisted = pinned
    .filter(s => !order.has(s.id))
    .sort((a, b) => {
      const ao = a.pinnedOrder ?? Number.POSITIVE_INFINITY
      const bo = b.pinnedOrder ?? Number.POSITIVE_INFINITY
      if (ao !== bo) return ao - bo
      if (Number.isFinite(ao)) return 0 // both ordered — stable sort keeps their relative order
      const byStart = a.startedAt.localeCompare(b.startedAt)
      return byStart !== 0 ? byStart : a.id.localeCompare(b.id)
    })
  unlisted.forEach((s, i) => order.set(s.id, ids.length + i))
  return order
}

/** Carry a session's list pin onto its SUCCESSOR — the shared rule behind
 *  every succession path that already copies `keepAlive` (`continue-fresh`,
 *  both restart spawn paths). `pinned` is the only flag that exempts a
 *  keepAlive row from the boot-resume idle cutoff
 *  (`eager-resume.ts` `staleKeepAlive`), so a succession that drops it
 *  silently un-pins a long-lived brain. The retired predecessor KEEPS its
 *  own pin, exactly as it keeps `keepAlive`, and the successor inherits the
 *  same `pinnedOrder` slot (a legacy pin with no order stays unordered and
 *  sorts by `startedAt`, same as its predecessor). No-op for an unpinned
 *  source, so an accidental opt-in is impossible. */
export function carrySessionPin(
  registry: Pick<SessionsRegistry, "setPinned">,
  from: Pick<SessionDescriptor, "pinned" | "pinnedOrder">,
  toId: string,
): void {
  if (from.pinned !== true) return
  const to = registry.setPinned(toId, true)
  if (from.pinnedOrder !== undefined) to.pinnedOrder = from.pinnedOrder
}
