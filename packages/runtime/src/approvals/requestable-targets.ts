/**
 * Requestable approval targets.
 *
 * `approval_request` accepts a `target` only when it is declared here. Each
 * target carries a strict schema for the pinned `payload`, and the daemon
 * builds `kind`, `title` and `preview` from that payload: what a decider reads
 * can never differ from what is pinned. The same function serves every
 * surface that opens a request on a named target.
 */

import { z } from "zod"

/** The one requestable target: merge a pull request at an exact head commit. */
export const PULL_REQUEST_MERGE_TARGET = "action:pull-request:merge"

/** The longest lifetime of a pending request on this target. */
export const PULL_REQUEST_MERGE_MAX_TTL_MS = 2 * 60 * 60 * 1000

const pullRequestMergePayload = z
  .object({
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repo must be "owner/name"'),
    number: z.number().int().positive(),
    headSha: z.string().regex(/^[0-9a-f]{40}$/, "headSha must be 40 lowercase hex characters"),
  })
  .strict()

export interface RequestableTargetDescription {
  kind: string
  title: string
  preview: unknown
  /** The validated payload, rebuilt from the schema's output. */
  payload: unknown
  /** Ceiling on the lifetime of a pending request. */
  maxTtlMs: number
}

interface RequestableTarget {
  describe(payload: unknown): RequestableTargetDescription
}

const TARGETS: Record<string, RequestableTarget> = {
  [PULL_REQUEST_MERGE_TARGET]: {
    describe(raw) {
      const parsed = pullRequestMergePayload.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(
          `payload does not match the schema of ${PULL_REQUEST_MERGE_TARGET}: ${issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid"}`,
        )
      }
      const { repo, number, headSha } = parsed.data
      return {
        kind: PULL_REQUEST_MERGE_TARGET,
        title: `Merge ${repo}#${number} at ${headSha.slice(0, 12)}`,
        preview: { repo, number, headSha },
        payload: parsed.data,
        maxTtlMs: PULL_REQUEST_MERGE_MAX_TTL_MS,
      }
    },
  },
}

export function isRequestableTarget(target: string): boolean {
  return Object.hasOwn(TARGETS, target)
}

export function requestableTargets(): string[] {
  return Object.keys(TARGETS)
}

/** Validate a request on a named target, or throw. Unknown target and out-of-schema payload are refused. */
export function describeRequestableTarget(target: string, payload: unknown): RequestableTargetDescription {
  if (!isRequestableTarget(target)) {
    throw new Error(`target "${target}" is not requestable; requestable targets: ${requestableTargets().join(", ")}`)
  }
  return TARGETS[target]!.describe(payload)
}

/** The expiry a request on a requestable target gets: the requested one, never past the ceiling. */
export function cappedExpiresAt(requested: string | undefined, maxTtlMs: number, nowMs = Date.now()): string {
  const ceiling = nowMs + maxTtlMs
  const asked = requested === undefined ? Number.NaN : Date.parse(requested)
  return new Date(Number.isFinite(asked) ? Math.min(asked, ceiling) : ceiling).toISOString()
}
