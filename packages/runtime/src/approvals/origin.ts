/**
 * The origin chain of an approval: what the daemon already knows about the
 * session an approval is asked for (`ApprovalRecord.originSessionId`),
 * resolved once at request time and frozen on the record.
 *
 * Every field comes from the sessions registry, never from a caller:
 *  - `parentSessionId` / `rootSessionId`: the `parentSessionId` lineage the
 *    registry records at spawn (`session_tree` walks the same links);
 *  - `workflow`: the `meta.workflowId` / `meta.workflowRunId` a workflow's
 *    step sessions carry (`sessions-registry-agent-host.ts`), on the origin
 *    session or its nearest ancestor that has them;
 *  - `cron`: the `cron:<jobId>` origin an agent-action cron spawn carries
 *    (`cron-scheduler.ts` → `agent_start.origin`), same nearest-ancestor
 *    rule. A cron run id is minted only when the run is finalized, after
 *    the session's turn, so it is never known at request time and is not
 *    recorded.
 */

import { z } from "zod"

import type { ApprovalOrigin } from "./types.js"

/** `ApprovalOrigin` as an output schema, for the surfaces that list it. */
export const approvalOriginSchema = z.object({
  parentSessionId: z.string().optional(),
  rootSessionId: z.string().optional(),
  workflow: z.object({ id: z.string(), runId: z.string().optional() }).optional(),
  cron: z.object({ id: z.string() }).optional(),
})

/** The descriptor fields the walk reads (a `SessionDescriptor` subset). */
export interface OriginSessionView {
  parentSessionId?: string
  origin?: string
  meta?: Readonly<Record<string, string>>
}

/** Lineage hops followed at most: the orchestrator depth cap is far below
 *  this; it only bounds a corrupt (cyclic) registry. */
const MAX_HOPS = 64

const CRON_ORIGIN_PREFIX = "cron:"

/** Resolve the origin chain of `sessionId`, or `undefined` when the daemon
 *  knows nothing beyond the session itself (an unknown session, or a root
 *  session started by the operator, outside any workflow or cron). */
export function resolveApprovalOrigin(
  sessionId: string,
  get: (id: string) => OriginSessionView | undefined,
): ApprovalOrigin | undefined {
  const self = get(sessionId)
  if (!self) return undefined

  let workflow: ApprovalOrigin["workflow"]
  let cron: ApprovalOrigin["cron"]
  let rootSessionId: string | undefined
  const seen = new Set<string>([sessionId])
  let current: OriginSessionView | undefined = self
  let currentId = sessionId
  for (let hop = 0; current && hop <= MAX_HOPS; hop++) {
    if (!workflow) {
      const id = current.meta?.workflowId
      const runId = current.meta?.workflowRunId
      if (id) workflow = { id, ...(runId ? { runId } : {}) }
    }
    if (!cron && current.origin?.startsWith(CRON_ORIGIN_PREFIX)) {
      const id = current.origin.slice(CRON_ORIGIN_PREFIX.length)
      if (id) cron = { id }
    }
    if (currentId !== sessionId) rootSessionId = currentId
    const parentId = current.parentSessionId
    if (!parentId || seen.has(parentId)) break
    seen.add(parentId)
    const parent = get(parentId)
    if (!parent) {
      // The parent row is gone (gc'd) but its id is still the furthest
      // known ancestor.
      rootSessionId = parentId
      break
    }
    current = parent
    currentId = parentId
  }

  const origin: ApprovalOrigin = {
    ...(self.parentSessionId ? { parentSessionId: self.parentSessionId } : {}),
    ...(rootSessionId ? { rootSessionId } : {}),
    ...(workflow ? { workflow } : {}),
    ...(cron ? { cron } : {}),
  }
  return Object.keys(origin).length > 0 ? origin : undefined
}

/**
 * The principal a permission or approval line applies to. A harness, workflow
 * or cron call belongs to the root of its lineage: this returns that root's
 * session id, so the line is resolved against the lineage's owner rather than
 * one step deep. `fallback` is used when the origin has no root (a root
 * session, or no session at all): the caller session when there is one, the
 * daemon owner otherwise.
 *
 * Pure: it reads only the frozen origin the engine already resolved, never the
 * registry.
 */
export function principalOfOrigin(
  origin: Pick<ApprovalOrigin, "rootSessionId"> | undefined,
  fallback = "owner",
): string {
  return origin?.rootSessionId ?? fallback
}
