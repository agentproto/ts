---
name: ap-accounts
description: "Manage which subscription accounts agentproto sessions bill: read provider quota (quota_status), see which accounts are exhausted (account_health_list), swap or reorder account slots (account_slots_swap/prefer/list) and reopen an account (account_health_clear). Trigger when a subscription hit its limit, before a large job to check headroom, or when asked to move sessions to another account."
---

# ap-accounts

## MCP profile: admin for slots and health, full only for quota

`account_slots_*` and `account_health_*` belong to the daemon's `admin` MCP
profile (and `full`). `quota_status` is `full` only: an `admin` session does
not see it, and in a session narrowed to `core`, `orchestrator` or `apps` none
of these tools are in `tools/list`. A "missing" tool is a profile question.

## Tools

<!-- tools:quota -->

<!-- tools:account-health -->

<!-- tools:account-slots -->

## Task: read the quota before a big job

1. Find the profile id with `auth_profile_list`, then call `quota_status`
   with it (a real id, not a `slot:` ref; or with no `profileRef` for this session's own account).
2. Compare `windows[].remainingPct` with the size of the job. A window near
   0 with a `resetsAt` soon is worth waiting for; one far away is not.
3. An error such as `no_reader` or `reader_returned_nothing` means unknown,
   not empty: do not treat it as zero or as plenty.

## Task: an account is exhausted, move to the other one

1. `account_health_list`: find the account with `state: "exhausted"` and its
   `until`. Nothing starts on it until then, and a slot skips it.
2. `account_slots_list`: see which slot points at it and which alive sessions
   bill it.
3. For a `team-primary` / `team-secondary` pair, run `account_slots_swap`
   with `dryRun: true` and read `moved`, then run it for real. Add
   `moveAlive` only if the running sessions must change account now; each is
   restarted with its context under a new session id.
4. For a slot that lists several accounts, use `account_slots_prefer` instead.
   A multi-account slot already skips exhausted accounts on its own at spawn,
   so reorder only to express a preference.
5. If every account of a slot is spent, a spawn on `slot:<name>` fails with
   `account_slot_exhausted`, whose `details.retryAfter` is the nearest return
   time.

## Task: reopen an account that was topped up

An exhausted account returns by itself once `until` has passed (state
`probing`, the next real turn is the trial). When it was recharged earlier,
call `account_health_clear` with its real profile id. If it is still empty the
next failed turn closes it again with a longer backoff, so check
`quota_status` first when unsure.

## From the shell

`agentproto accounts slots|swap|prefer|health` and `agentproto quota status --profile <ref>`
wrap these tools; the generated reference above lists each command with its tool.

## Gotchas

- Slots are defined in `~/.agentproto/config.json` under `accountSlots`
  (`agentproto config set accountSlots.claude-primary team-primary`); the tools
  here only list, swap and reorder them.
- Spawn, restart and fallback inputs that take a `profileRef` also take
  `slot:<name>`, resolved at the moment of use. `quota_status` and
  `account_health_clear` take a real profile id only (a `slot:` ref is
  `profile_not_found` or refused); health and quota are per real profile.
- A rejected key (401 or 403) is a broken account, not an exhausted one; it is
  not moved in silence. Fix the credential with the `ap-models-auth` skill.
- Swapping without `moveAlive` changes only new spawns, restarts and
  `turnRetry` fallbacks.

## Pointers

- ap-models-auth: auth profiles, catalog and spend estimates.
- ap-spawn-agent: sessions and their access profile.
