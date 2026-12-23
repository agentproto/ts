/** The `maintain` section of the user config: its types and schemas. */

import { z } from "zod"
import { MODEL_ROLE_PRESET_NAMES } from "../model-roles.js"

/**
 * Where `maintain_run` reports: the same shape as the `maintain` workflow's
 * `notify` input (`{ provider?, alias?, address?, source? }`, plus the
 * legacy `channel`). Passed to the workflow verbatim.
 */
export interface MaintainNotifyConfig {
  provider?: "telegram" | "agentpush"
  alias?: string
  address?: string
  source?: string
  channel?: string
}

/**
 * `maintain`: which repos the repo-maintenance runs cover, and the run
 * defaults, for `agentproto maintain --all` and the daemon's `maintain_run`
 * tool. Everything personal to one operator (which repos, the notification
 * target) lives here, in the uncommitted user config, so the shipped
 * routines stay generic.
 *
 * Repo list = (workspaces ? registered non-app workspaces that are a repo
 * toplevel : none) + (discover ? repos owning a worktree under
 * `worktrees.root` + `worktrees.extraRoots` : none) + `repos`, minus
 * `exclude`, deduped by
 * realpath of each repo's main toplevel. Explicit `--repo` / `repos` inputs
 * are added on top and are not filtered by `exclude`.
 */
export interface MaintainConfig {
  /** Include every workspace registered in `~/.agentproto/workspaces.json`
   *  (`agentproto workspace add`) that is not app-owned (`ownerApp`) and
   *  whose path is a git repo's toplevel. Default true. */
  workspaces?: boolean
  /** Discover repos owning a worktree under the worktrees roots. Default true. */
  discover?: boolean
  /** Extra repos (any dir inside one; `~/` expands), added to discovery. */
  repos?: string[]
  /** Repos left out (any dir inside one; `~/` expands). */
  exclude?: string[]
  /** Default `maxReviews` per run when the caller gives none. */
  maxReviews?: number
  /** Default reviewer model preset when the caller gives none. */
  reviewPreset?: string
  /** Default report target when the caller gives none. */
  notify?: MaintainNotifyConfig
  /** Most maintain runs (one per repo) executing at once; the rest wait
   *  `queued`. Default `DEFAULT_MAINTAIN_CONCURRENCY`. */
  concurrency?: number
  /** Operator label of the session a run's reviewer sessions nest under when
   *  no session calls `maintain_run` (a routine, a human). */
  supervisor?: string
  /** What a run does with `salvage` verdicts. */
  salvage?: {
    /** Open each pushed `pr-candidate` with no open PR as a draft PR. Default false. */
    openDraftPrs?: boolean
  }
}

export const maintainNotifyConfigSchema: z.ZodType<MaintainNotifyConfig> = z
  .object({
    provider: z.enum(["telegram", "agentpush"]).optional(),
    alias: z.string().min(1).optional(),
    address: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
  })
  .passthrough()

/** Default `maintain.concurrency`: maintain runs (one per repo) executing at once. */
export const DEFAULT_MAINTAIN_CONCURRENCY = 2

/** `maintain` block (see `MaintainConfig`). Exported so `maintain-repos.ts`
 *  validates the section with the same schema `config_set` uses. */
export const maintainConfigSchema: z.ZodType<MaintainConfig> = z
  .object({
    workspaces: z.boolean().optional(),
    discover: z.boolean().optional(),
    repos: z.array(z.string().min(1)).optional(),
    exclude: z.array(z.string().min(1)).optional(),
    maxReviews: z.number().int().min(1).optional(),
    reviewPreset: z.enum(MODEL_ROLE_PRESET_NAMES).optional(),
    notify: maintainNotifyConfigSchema.optional(),
    concurrency: z.number().int().min(1).optional(),
    supervisor: z.string().min(1).optional(),
    salvage: z.object({ openDraftPrs: z.boolean().optional() }).passthrough().optional(),
  })
  .passthrough()
