/**
 * Rate-limit bucket per `gh` sub-command.
 *
 * The table is calibrated, not assumed: `scripts/calibrate-gh-buckets.mjs`
 * (manual, real network, never in CI) runs each sub-command with
 * `GH_DEBUG=api` and records the endpoints hit plus the
 * `x-ratelimit-resource` response header. CI only checks that every
 * sub-command the daemon uses has an entry (see the table test). A
 * sub-command that is not in the table is counted in the `unknown` bucket.
 */

/*
 * Calibration (gh 2.x, real run, 2026-12-02): `pr view|checks|list` and
 * `api graphql` hit only `POST /graphql` (graphql; `pr checks` makes 4 such
 * calls per run, counted as one). `pr diff` makes one graphql call AND one
 * `GET /repos/.../pulls/N` (core): charged to core, its second call is a known
 * undercount of graphql. `api <path>` hits core. `api rate_limit` answers with
 * the core header but is not charged by GitHub: bucket `none`. `auth token`
 * makes no network call.
 */
export type GhBucket = "core" | "graphql" | "search" | "none" | "unknown"

/** Key = first one or two words of the gh argv. Longest match wins. */
export const GH_BUCKET_TABLE: Readonly<Record<string, GhBucket>> = {
  "api graphql": "graphql",
  "api rate_limit": "none",
  "api search": "search",
  "api": "core",
  "auth token": "none",
  "auth status": "none",
  "pr view": "graphql",
  "pr checks": "graphql",
  "pr list": "graphql",
  "pr status": "graphql",
  "pr create": "graphql",
  "pr edit": "graphql",
  "pr comment": "graphql",
  "pr diff": "core",
  "run view": "core",
  "run list": "core",
  "run watch": "core",
  "repo view": "graphql",
  "issue view": "graphql",
  "issue list": "graphql",
  "search": "search",
}

/** Sub-commands the daemon actually issues; each must have a table entry. */
export const GH_SUBCOMMANDS_USED: readonly string[] = [
  "api",
  "api graphql",
  "api rate_limit",
  "auth token",
  "pr view",
  "pr diff",
  "pr checks",
  "pr list",
  "pr create",
  "pr edit",
  "run view",
]

export interface GhClassification {
  command: string
  bucket: GhBucket
}

const OPTS_WITH_VALUE = new Set(["-R", "--repo", "-C", "--hostname", "-H", "--header"])

/** Classify a gh argv. `api <path>` is classified by path (graphql / rate_limit / search). */
export function classifyGhArgs(args: readonly string[]): GhClassification {
  const words: string[] = []
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const a = args[i]!
    if (a.startsWith("-")) {
      if (OPTS_WITH_VALUE.has(a)) i++
      continue
    }
    words.push(a)
  }
  if (words[0] === "api" && words[1]) {
    const path = words[1].replace(/^\/+/, "").split("?")[0]!
    const head = path.split("/")[0]!
    const key = `api ${head}`
    const hit = GH_BUCKET_TABLE[key]
    if (hit) return { command: key, bucket: hit }
    return { command: "api", bucket: GH_BUCKET_TABLE["api"]! }
  }
  const two = words.slice(0, 2).join(" ")
  if (GH_BUCKET_TABLE[two]) return { command: two, bucket: GH_BUCKET_TABLE[two]! }
  if (words[0] && GH_BUCKET_TABLE[words[0]]) return { command: words[0], bucket: GH_BUCKET_TABLE[words[0]]! }
  return { command: two || "(none)", bucket: "unknown" }
}
