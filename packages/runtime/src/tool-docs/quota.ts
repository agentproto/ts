import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `accounts/quota-status-tool.ts` (the tool and its error codes),
 * `docs/cli/verbs/quota.md` (CLI).
 */
export const quotaToolDoc = defineToolFamilyDoc({
  family: "quota",
  title: "Provider quota for an auth profile",
  summary: "Read the live remaining quota and credits a provider reports for one auth profile.",
  whenToUse: [
    "Check how much of a subscription window or balance is left before starting a long job.",
    "Find out why an account looks exhausted and when its window resets.",
  ],
  workflow: [
    "Pick the profile id from `auth_profile_list`, or omit `profileRef` to read the calling session's own account.",
    "Call `quota_status` and read `windows[].remainingPct` and `resetsAt`, plus `credits` when present.",
    "If a window is at 0, call `account_health_list`: the reading has already closed that account until `resetsAt`.",
  ],
  cliCommands: [
    {
      verb: "quota",
      command: "agentproto quota status --profile team-primary",
      note: "Same as `quota_status`; `--profile` is required on the CLI, which has no calling session.",
    },
  ],
  seeAlso: ["account-health", "account-slots", "ap-accounts", "ap-models-auth"],
  tools: {
    quota_status: {
      effect: "external",
      examples: [
        {
          label: "Read a named profile",
          args: { profileRef: "team-primary" },
          outcome:
            "Returns one status as JSON text: `basis`, `windows` (each with `remainingPct` 0 to 100 and `resetsAt` when known) and `credits` when the provider reports a balance.",
        },
        {
          label: "Read the calling session's own account",
          args: {},
          outcome: "Same shape, for the profile this session bills; an error `profile_ref_required` if it has none.",
        },
      ],
      returns:
        "On failure an error result `{ error, message }` with `error` one of `profile_ref_required`, `profile_not_found`, `no_reader`, `credential_missing`, `credential_rejected`, `rate_limited`, `provider_unreachable`, `reader_returned_nothing`. These mean unknown, never zero.",
      pitfalls: [
        "`basis: \"probe\"` readings (Anthropic subscriptions) send one tiny request, so each read spends about one token of the subscription.",
        "A reading with a window at 0 and a `resetsAt` closes the account in the health file as a side effect, and headroom reopens it.",
        "It does not store its figures for `account_health_list`'s `quota` field; that field comes only from a stored live remaining-quota probe.",
        "`refresh` is accepted and ignored: nothing is cached, every call is live.",
        "Only some endpoints have a reader; others return `no_reader`.",
      ],
    },
  },
})
