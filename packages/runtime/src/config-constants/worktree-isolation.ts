/**
 * Leaf constants for `worktree-isolation.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `worktree-isolation.ts` re-exports them unchanged.
 */

import type { SharedCheckoutPolicy, WorktreeIsolationMode } from "../config/config.js"

/** Env override for the isolation policy. Highest-priority source, ahead of
 *  the `worktrees.isolation` config field: see `loadWorktreeIsolation`. */
export const WORKTREE_ISOLATION_ENV = "AGENTPROTO_WORKTREES_ISOLATION"

/** Env override for the daemon-wide cap on concurrently running HEAVY
 *  worktree-provisioning segments (`depsCmd` etc.). Highest-priority source,
 *  ahead of `worktrees.provisionConcurrency`. Enforced by
 *  `@agentproto/worktree`'s scheduler (which reads the same env name); the
 *  runtime only carries the name and the default for the config registry. */
export const WORKTREE_PROVISION_CONCURRENCY_ENV = "AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY"

/** Default cap on concurrently running heavy provisioning segments. Mirrors
 *  `@agentproto/worktree`'s `DEFAULT_PROVISION_CONCURRENCY` (a CLI test pins
 *  the two together, the runtime takes no dependency on that package). */
export const DEFAULT_WORKTREE_PROVISION_CONCURRENCY = 2

/** Env overrides for the provisioning boot bounds, ahead of
 *  `worktrees.provisionStallTimeoutMs` / `provisionMaxMs`. Enforced by
 *  `@agentproto/worktree` (same names; a CLI test pins them together). */
export const WORKTREE_PROVISION_STALL_TIMEOUT_ENV = "AGENTPROTO_WORKTREES_PROVISION_STALL_TIMEOUT_MS"
export const WORKTREE_PROVISION_MAX_ENV = "AGENTPROTO_WORKTREES_PROVISION_MAX_MS"

/** Defaults for those bounds; mirror `@agentproto/worktree`'s. */
export const DEFAULT_WORKTREE_PROVISION_STALL_TIMEOUT_MS = 120_000
export const DEFAULT_WORKTREE_PROVISION_MAX_MS = 30 * 60_000

/** Env override for the primary-checkout guard (`worktrees.sharedCheckout`). */
export const WORKTREE_SHARED_CHECKOUT_ENV = "AGENTPROTO_WORKTREES_SHARED_CHECKOUT"

/** Default guard policy: warn, never change where a spawn lands. */
export const DEFAULT_SHARED_CHECKOUT_POLICY: SharedCheckoutPolicy = "warn"

/** The default when nothing is configured. Back-compat-preserving: a caller
 *  that passes no `worktree` field spawns exactly where it asked. */
export const DEFAULT_WORKTREE_ISOLATION: WorktreeIsolationMode = "on-request"
