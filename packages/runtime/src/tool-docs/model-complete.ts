import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `accounts/model-complete.ts` (the call and its error codes),
 * `accounts/model-complete-tool.ts` (the MCP tool).
 */
export const modelCompleteToolDoc = defineToolFamilyDoc({
  family: "model-complete",
  title: "One-shot model completion",
  summary: "Make one short model call through the daemon, without starting an agent session.",
  whenToUse: [
    "A tiny, latency-bound call such as a short classification, where a full session would be far too heavy.",
    "You want the daemon to hold the provider credential instead of the caller.",
  ],
  workflow: [
    "Pick an API-key profile id from `auth_profile_list` (or a `slot:<name>`) and a model it allows.",
    "Call `model_complete` with `prompt` (and `system`) and a small `timeoutMs`.",
    "On `unsupported_for_oneshot`, fall back to a session: subscription profiles cannot be used outside their harness.",
  ],
  cliCommands: [],
  seeAlso: ["auth-profile", "account-health", "account-slots", "quota"],
  tools: {
    model_complete: {
      effect: "external",
      examples: [
        {
          label: "Classify a short text",
          args: { profileRef: "team-primary", model: "gpt-5-mini", prompt: "Answer yes or no: is 7 prime?", maxTokens: 8, timeoutMs: 5000 },
          outcome: "Returns `{text, model, profileRef, usage, ms}` as JSON text.",
        },
      ],
      returns:
        "On failure an error result `{ error, message }` with `error` one of `invalid_input`, `profile_not_found`, `profile_disabled`, `model_not_allowed`, `unsupported_for_oneshot`, `credential_missing`, `credential_rejected`, `rate_limit`, `usage_limit`, `slot_exhausted` (with `retryAfter`), `upstream_5xx`, `upstream_error`, `timeout`.",
      pitfalls: [
        "Only API-key profiles on OpenAI-compatible endpoints or Anthropic are served. Subscription (`oauth-bearer`) profiles are refused on purpose (their token is only valid inside its own harness) and so are sub-account pinned profiles: both return `unsupported_for_oneshot`; use an API-key profile, or a session.",
        "A real `usage_limit` (not a per-address cap, not a plain rate limit) marks the account in the account health file; a successful call clears its entry.",
        "`slot_exhausted` carries `retryAfter`: retry after that time.",
        "Single leg only: there is no race across several profiles yet.",
        "The call spends real tokens on the profile's account.",
      ],
    },
  },
})
