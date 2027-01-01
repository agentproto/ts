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

import { RESERVED_SLUGS } from "../sites/types.js"

/** Merge a pull request at an exact head commit. */
export const PULL_REQUEST_MERGE_TARGET = "action:pull-request:merge"

/** Publish a site package: what the person reads is the package, its name and its version. */
export const SITE_PUBLISH_TARGET = "action:site:publish"

/** Stop one site by id. */
export const SITE_STOP_TARGET = "action:site:stop"

/** The longest lifetime of a pending request on this target. */
export const PULL_REQUEST_MERGE_MAX_TTL_MS = 2 * 60 * 60 * 1000

/**
 * A site decision lives two hours, like a pull-request merge: a card given
 * for a package (or a stop) must not still be spendable days later.
 */
export const SITE_TARGET_MAX_TTL_MS = 2 * 60 * 60 * 1000

/** A path inside a package: relative, no `..`, no leading slash, no backslash, no control byte. */
const PACKAGE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\u0000-\u001f\\]+$/

/**
 * The package a publish is approved for. `slug` and `expectedVersion` are
 * REQUIRED: without them, an approval given for a new site could replace an
 * existing one, and an old approval could bring an old version back. An empty
 * `slug` is a value, not a missing one: it means the account's own address,
 * which only a first site may take, and the service refuses a second.
 *
 * The schema repeats the daemon's own name rule rather than trusting the
 * caller: a card may be described by any surface, and a person must never be
 * shown a name the service will refuse once the card is spent.
 */
const sitePublishPayload = z
  .object({
    action: z.enum(["create", "replace"]),
    slug: z
      .string()
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)?$/,
        "slug must be empty (the account's own address) or 1 to 40 lower-case ASCII letters, digits or inner hyphens, with no accent, no space and no leading or trailing hyphen",
      ),
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .describe("0 for a creation; the version being replaced otherwise"),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/, "digest must be sha256:<64 lower-case hex>"),
    entry: z.string().min(1).max(255).regex(PACKAGE_PATH, "entry must be a relative path inside the package"),
    port: z.number().int().min(1024).max(65535),
  })
  .strict()
  // A card must describe the act it authorizes: a creation is version 0, a
  // replacement is a version that exists, so "create version 5" cannot be
  // approved as if it were "version 1".
  .refine(
    value => (value.action === "create" ? value.expectedVersion === 0 : value.expectedVersion >= 1),
    {
      message: "a create expects version 0, a replace expects 1 or more",
      path: ["expectedVersion"],
    },
  )
  // The names a host keeps for itself are refused here too: `assertSlug` stops
  // them upstream, but a card described by another surface must not show one.
  .refine(value => !RESERVED_SLUGS.includes(value.slug), {
    message: `slug may not be one of the names a host keeps for itself (${RESERVED_SLUGS.join(", ")})`,
    path: ["slug"],
  })

/**
 * A stop names the site AND the version it is stopping: without the version,
 * an approval given on Monday could stop the site on Friday, after it moved on.
 */
const siteStopPayload = z
  .object({
    siteId: z.string().regex(/^s_[0-9a-f]{20}$/, "siteId must be the service's own id (s_ + 20 hex)"),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe("the version being stopped"),
  })
  .strict()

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
  [SITE_PUBLISH_TARGET]: {
    describe(raw) {
      const parsed = sitePublishPayload.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(
          `payload does not match the schema of ${SITE_PUBLISH_TARGET}: ${issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid"}`,
        )
      }
      const { action, slug, expectedVersion, digest, entry, port } = parsed.data
      const short = digest.slice("sha256:".length, "sha256:".length + 12)
      // An empty slug is not a missing name: it is the account's own address,
      // and the card has to say so rather than show empty quotes.
      const named = slug === "" ? "the account's own address" : `"${slug}"`
      const site = slug === "" ? "the site at the account's own address" : `the site "${slug}"`
      return {
        kind: SITE_PUBLISH_TARGET,
        title:
          action === "create"
            ? `Publish a new site at ${named} (version 1)`
            : `Replace ${site} version ${expectedVersion}`,
        preview: {
          summary:
            action === "create"
              ? `Publish a new site at ${named}: ${entry} listening on port ${port}.`
              : `Publish a new version of ${site}, replacing version ${expectedVersion}: ${entry} listening on port ${port}.`,
          sections: [
            {
              title: "Package",
              text: `Fingerprint sha256 ${short}… — this is the exact archive that will be served. A different archive cannot use this approval.`,
            },
            {
              title: "Site",
              text:
                action === "create"
                  ? "A new site is created; its address is chosen by the hosting service."
                  : `Version ${expectedVersion} of ${site} is replaced; the site, its files and its data stay.`,
            },
            {
              title: "What it does not do",
              text: "No image is built, no other site is touched, and stopping the site stays a separate decision.",
            },
          ],
        },
        payload: parsed.data,
        maxTtlMs: SITE_TARGET_MAX_TTL_MS,
      }
    },
  },
  [SITE_STOP_TARGET]: {
    describe(raw) {
      const parsed = siteStopPayload.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new Error(
          `payload does not match the schema of ${SITE_STOP_TARGET}: ${issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid"}`,
        )
      }
      const { siteId, expectedVersion } = parsed.data
      return {
        kind: SITE_STOP_TARGET,
        title: `Stop site ${siteId} (version ${expectedVersion})`,
        preview: {
          summary: `Stop the site ${siteId}, version ${expectedVersion}: its address stops being served and its process stops.`,
          sections: [
            {
              title: "What stays",
              text: "Its files and its data are kept. Stopping is not deleting, and a stopped site can be published again.",
            },
            {
              title: "What it costs",
              text: "A stopped site still counts against the account's site limit.",
            },
          ],
        },
        payload: parsed.data,
        maxTtlMs: SITE_TARGET_MAX_TTL_MS,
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
