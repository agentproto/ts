# @agentproto/accounts

## 0.1.0

### Minor Changes

- 0820878: New `@agentproto/accounts`: the account engine (slots, health, model allow-list, pins, clock) behind
  ports, with in-memory implementations, and the account fields `costBasis`, `plane` and `uses`. The
  daemon keeps its files and `config.json` as adapters behind the ports; its behaviour is unchanged.
- 7ac2003: Account choice: rendez-vous hashing over the full account list, a conversation pin with a time to
  live, calls without a conversation spread by load, an `all_accounts_resting` error with the nearest
  return, and a switch budget (one switch per request, wait when the wait is short and the prefix big).
