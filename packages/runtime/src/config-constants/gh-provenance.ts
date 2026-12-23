/**
 * Leaf constants for `gh-provenance-shim.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `gh-provenance-shim.ts` re-exports them unchanged.
 */

/** Env override for the opt-in policy: highest precedence, ahead of the
 *  `provenance.wrapGh` config field. See {@link loadProvenanceWrapGh}. */
export const PROVENANCE_WRAP_GH_ENV = "AGENTPROTO_PROVENANCE_WRAP_GH"

/** The default when nothing is configured. OFF: provenance stamping is an
 *  opt-in feature, never applied to a session that didn't ask for it. */
export const DEFAULT_WRAP_GH = false

/** Flag the daemon sets so the shim knows it was intentionally installed
 *  (belt-and-braces; the shim's presence on PATH is the real signal). `0` makes
 *  the shim pass every call through. */
export const GH_PROVENANCE_ENABLE_ENV = "AGENTPROTO_GH_PROVENANCE"
