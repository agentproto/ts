/**
 * Leaf constants for `spawn-dedupe.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `spawn-dedupe.ts` re-exports them unchanged.
 */

import type { SpawnDedupeMode } from "../config/config.js"

/** Env override for the dedupe policy. Highest-priority source, ahead of
 *  the `spawn.dedupe` config field: see `loadSpawnDedupe`. */
export const SPAWN_DEDUPE_ENV = "AGENTPROTO_SPAWN_DEDUPE"

/** The default when nothing is configured. Mirrors `attach`: deriving is
 *  ON by default because the false-dedup boundary (label-gated, see the
 *  module docblock) already excludes the one pattern (unlabelled fan-out)
 *  that would make "always" unsafe. */
export const DEFAULT_SPAWN_DEDUPE: SpawnDedupeMode = "always"
