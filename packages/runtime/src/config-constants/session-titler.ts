/**
 * Leaf constants for `session-titler.ts`: the env names and defaults the config
 * registry (`config-schema.ts`, `config-tools.ts`) reads. They live here, with
 * no value import, so the config modules do not import the domain module
 * (which itself loads config). `session-titler.ts` re-exports them unchanged.
 */

/** Default OpenRouter model used to generate titles. */
export const DEFAULT_TITLER_MODEL = "z-ai/glm-5.2@openrouter"
