import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `accounts/slot-tools.ts` (every tool), `accounts/slots.ts` (plans, row
 * shape, move rules), `tool-profiles.ts` (profile), `docs/cli/verbs/accounts.md` (CLI).
 */
export const accountSlotsToolDoc = defineToolFamilyDoc({
  family: "account-slots",
  title: "Account slots: which subscription new sessions bill",
  summary:
    "Read the `accountSlots` map of config.json, swap a primary/secondary pair or reorder a multi-account slot, and optionally move the alive sessions with it.",
  whenToUse: [
    "A subscription is exhausted and new sessions should land on the other account without editing presets.",
    "See which real account each slot points at and which alive sessions bill it.",
    "Put a chosen account at the head of a slot that lists several accounts.",
  ],
  workflow: [
    "Call `account_slots_list` to see each slot, the account a spawn lands on now (`profileRef`), any `problem` or `health`, and the `aliveSessions` on it.",
    "For a `<family>-primary` / `<family>-secondary` pair of single accounts, call `account_slots_swap` with `dryRun: true`, check `before`, `after` and `moved`, then call it again without `dryRun`.",
    "For a slot that lists several accounts, call `account_slots_prefer` with the `slot` and the real `profile` id (an id from `auth_profile_list`) to put it first.",
    "Add `moveAlive: true` only when running sessions must change account too: each one is restarted with its context under a new session id (read `moved[].to`).",
  ],
  cliCommands: [
    {
      verb: "accounts",
      command: "agentproto accounts slots",
      note: "Same as `account_slots_list`; add `--json` for the raw rows.",
    },
    {
      verb: "accounts",
      command: "agentproto accounts swap claude --dry-run",
      note: "Same as `account_slots_swap` (`--move-alive` is `moveAlive`).",
    },
    {
      verb: "accounts",
      command: "agentproto accounts prefer opencode-go team-secondary --dry-run",
      note: "Same as `account_slots_prefer`.",
    },
  ],
  seeAlso: ["account-health", "quota", "ap-accounts", "ap-models-auth"],
  tools: {
    account_slots_list: {
      effect: "read",
      examples: [
        {
          label: "List every slot with its health and alive sessions",
          args: {},
          outcome:
            "Returns `{ slots }`, sorted by slot name; each row has `slot`, `profileRef`, optional `problem` (`missing` or `disabled`) and `health`, `accounts` (only for a multi-account slot, in order) and `aliveSessions` (`id`, `label`, `via`).",
        },
      ],
      returns:
        "`slots[].profileRef` is the account a spawn lands on now: the first usable, open account of the slot, else its first member. `via: \"slot\"` means the session asked for `slot:<name>`, `via: \"profile\"` means it names the profile literally.",
      pitfalls: [
        "`health` appears only when the account has an entry that is not `ok`; its absence means open, not unknown.",
        "A single-account slot carries `health` on the row; a multi-account slot carries it on each `accounts[]` entry instead.",
        "No secret is returned, only profile ids.",
      ],
    },
    account_slots_swap: {
      effect: "write",
      examples: [
        {
          label: "Preview a swap and the sessions that would move",
          args: { family: "claude", moveAlive: true, dryRun: true },
          outcome:
            "Writes nothing; returns `{ family, dryRun: true, before, after, moved, failed }` where `moved` lists the alive sessions that would restart (`from`, `label`, no `to`).",
        },
        {
          label: "Swap and move the alive sessions",
          args: { family: "claude", moveAlive: true },
          outcome:
            "Exchanges `claude-primary` and `claude-secondary` in config.json, restarts each alive session on the departing account onto `slot:claude-primary`; `moved[].to` is the new session id, `failed` lists any that could not restart.",
        },
      ],
      returns:
        "`before` and `after` each hold `{ primary, secondary }` profile ids; `moved` and `failed` describe the session restarts.",
      pitfalls: [
        "It swaps the two slots named `<family>-primary` and `<family>-secondary` and refuses a slot that lists several accounts: use `account_slots_prefer` for those.",
        "Without `moveAlive`, running sessions keep their account until they restart or a `turnRetry.fallback` fires.",
        "A restarted session gets a new id; keep `moved[].to`. Dead sessions are never restarted.",
        "If config.json changed between planning and writing, the call fails and must be re-run.",
      ],
    },
    account_slots_prefer: {
      effect: "write",
      examples: [
        {
          label: "Preview putting an account first in a multi-account slot",
          args: { slot: "opencode-go", profile: "team-secondary", dryRun: true },
          outcome: "Returns `{ slot, dryRun: true, before, after, moved, failed }`; `after` lists the slot's accounts with `team-secondary` first and the others in their old order.",
        },
        {
          label: "Reorder and move the alive sessions that bill another account",
          args: { slot: "opencode-go", profile: "team-secondary", moveAlive: true },
          outcome: "Writes the new order, then restarts those sessions onto `slot:opencode-go`.",
        },
      ],
      returns: "`before` and `after` are the slot's accounts in order; `moved` and `failed` as for `account_slots_swap`.",
      pitfalls: [
        "A profile outside the slot is added at the head, so a typo in `profile` grows the slot instead of failing; check `after` on a dry run.",
        "`profile` must be a real profile id, never a `slot:` ref.",
        "The slot must already exist in config.json; the tool does not create one.",
      ],
    },
  },
})
