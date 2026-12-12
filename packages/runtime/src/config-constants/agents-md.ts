/**
 * Leaf constants for `agents-md.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `agents-md.ts` re-exports them unchanged.
 */

/** Config default for `agentsMd.inlineMaxKb`: see {@link AgentsMdConfig}. */
export const DEFAULT_AGENTS_MD_INLINE_MAX_KB = 8
