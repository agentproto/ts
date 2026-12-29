# @agentproto/accounts

## 0.2.0

### Minor Changes

- 02533bd: One state per account, login and quota together: `ok`, `expiring`, `exhausted`, `probing`, `login_required` (expired, missing or rejected) or `unknown`. `account_health_list` and `agentproto accounts health` show it for every enabled auth profile, and the daemon announces each change once as an `account.state` event on `/events`.

  A stored login that cannot be read right now (a locked keychain) is `unknown`, no longer `expired`: `inspect` marks it `undetermined`. `agentproto auth connect` now recognises a daemon that has no login route and says to update it.

  The macOS keychain source of a recipe is read without blocking the process, within 15 seconds; past that it is unreadable, not absent.

## 0.1.0

### Minor Changes

- 0820878: New `@agentproto/accounts`: the account engine (slots, health, model allow-list, pins, clock) behind
  ports, with in-memory implementations, and the account fields `costBasis`, `plane` and `uses`. The
  daemon keeps its files and `config.json` as adapters behind the ports; its behaviour is unchanged.
- 7ac2003: Account choice: rendez-vous hashing over the full account list, a conversation pin with a time to
  live, calls without a conversation spread by load, an `all_accounts_resting` error with the nearest
  return, and a switch budget (one switch per request, wait when the wait is short and the prefix big).
