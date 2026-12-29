import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `accounts/health-tools.ts` (both tools), `accounts/health.ts` (states,
 * backoff), `docs/cli/verbs/accounts.md` (CLI).
 */
export const accountHealthToolDoc = defineToolFamilyDoc({
  family: "account-health",
  title: "Account health: which accounts work, need a login or are exhausted",
  summary:
    "List the state of each account, login and quota together, and reopen an account that was topped up early.",
  whenToUse: [
    "A spawn was refused because every account of a slot is spent, and you need the return time.",
    "An account was recharged before its recorded return time and should be usable now.",
    "Check which accounts the daemon considers closed before a large job.",
  ],
  workflow: [
    "Call `account_health_list`; exhausted accounts come first, soonest `until` first.",
    "Read `account.status`: `login_required` needs a person (`agentproto auth reauth <profileRef>`, or `auth connect` without a terminal).",
    "Read `state`, `until`, `untilBasis` and `reason` for the quota side: an exhausted account returns by itself at `until`.",
    "If the account was topped up earlier, call `account_health_clear` with its real `profileRef` (taken from the list).",
  ],
  cliCommands: [
    {
      verb: "accounts",
      command: "agentproto accounts health",
      note: "Same as `account_health_list`; `--clear team-primary` is `account_health_clear`.",
    },
  ],
  seeAlso: ["account-slots", "quota", "ap-accounts", "ap-models-auth"],
  tools: {
    account_health_list: {
      effect: "read",
      examples: [
        {
          label: "List every known account",
          args: {},
          outcome:
            "Returns `{ accounts }`: every account with a health entry, listed in a slot, or with an enabled auth profile; each row has `profileRef`, `account` (its single state), `state` and, when an entry exists, `until`, `untilBasis`, `reason`, `since`, `strikes`; also `slots` and, for an Anthropic profile, the last stored `quota` when a live probe has stored one (absent otherwise).",
        },
      ],
      returns:
        "`accounts[].account.status` is `ok`, `expiring` (`loginExpiresAt`), `exhausted` (`until`), `probing`, `login_required` (`loginProblem`: `expired`, `missing`, `rejected`) or `unknown`; it is absent for a disabled or deleted profile. `accounts[].state` is the quota side alone: `ok`, `exhausted` (closed until `until`) or `probing` (`until` passed, eligible again, the next real turn is the trial). `untilBasis` is `provider`, `probe`, `observed` or `estimated`. `quota` appears only after a live probe stored a reading; `quota_status` reads live and reconciles account health but does not populate it.",
      pitfalls: [
        "`estimated` means nothing said when the account returns: the daemon applies 30 minutes, 2 hours, 6 hours, then 24 hours by strike.",
        "`quota` is whatever a live probe stored earlier and may be old (see `fetchedAt`), and it is omitted when no probe has stored one; no live probe is made here, so use `quota_status` for a fresh figure (a `quota_status` read does not store its figures here).",
        "A live remaining-quota probe fills the store (for example `usage_rollup` with `probe: true`); a `quota_status` reading only updates account health.",
        "`unknown` is not `ok`: nothing says the account works (an API key not used since the daemon started, for example). `rejected` and a proven `ok` come from real turns and are forgotten when the daemon restarts.",
        "To follow changes, listen to `account.state` on the daemon's `/events` instead of polling.",
        "An account with no entry is reported `state: ok` even if its real balance is empty; the daemon learns only from failed turns and quota readings.",
      ],
    },
    account_health_clear: {
      effect: "write",
      examples: [
        {
          label: "Reopen an account that was topped up",
          args: { profileRef: "team-primary" },
          outcome:
            "Returns `{ profileRef: \"team-primary\", cleared: true }`; `cleared: false` means it had no entry.",
        },
      ],
      returns: "`cleared` says whether an entry existed.",
      pitfalls: [
        "A `slot:` ref is refused: health is kept per real profile, so name the account (see `account_health_list`).",
        "Clearing does not recharge anything: if the account is still empty, the next failed turn closes it again with a new strike.",
      ],
    },
  },
})
