/**
 * Leaf constants for `spawn-attach.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `spawn-attach.ts` re-exports them unchanged.
 */

import type { SpawnAttachMode } from "../config/config.js"

/** Env override for the attach policy. Highest-priority source, ahead of the
 *  `spawn.attach` config field: see `loadSpawnAttach`. */
export const SPAWN_ATTACH_ENV = "AGENTPROTO_SPAWN_ATTACH"

/** The default when nothing is configured. Unlike worktree isolation, attach
 *  defaults ON: an orphaned executor is a bug, and the auto-parent is pure
 *  lineage that gates nothing. */
export const DEFAULT_SPAWN_ATTACH: SpawnAttachMode = "always"
