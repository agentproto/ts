# @agentproto/accounts

The account engine behind ports. The rules live here; files, configs and clocks do not.

| Port           | Role                                                              | In-memory         |
| -------------- | ----------------------------------------------------------------- | ----------------- |
| `SlotSource`   | the `slot name -> account ids` map (read, optional write)         | `MemorySlotSource`|
| `ProfileSource`| account lookup by id                                              | `MemoryProfileSource` |
| `ModelAllowlist` | whether an account may run a model                              | `memoryAllowlist` |
| `HealthStore`  | persistence of the health file, one atomic read-modify-write      | `MemoryHealthStore` |
| `PinStore`     | conversation to account pins, with a time to live                 | `MemoryPinStore`  |
| `Clock`        | epoch milliseconds                                                | `ManualClock`, `systemClock` |

- `createHealthEngine({ store, clock })`: a circuit breaker per account (`ok`, `exhausted`, `probing`),
  strikes and backoff, `parseExhaustionUntil` for provider messages, `reconcileHealthFromQuota`.
- `resolveSlot(ref, { slots, profiles, allowlist, health, model })`: `slot:<name>` to the first
  eligible account; never a spent account, never a silent fallback.
- Account fields, all optional on a stored profile: `costBasis` (`per_token`, `prepaid_balance`,
  `subscription`, `customer_key`), `plane` (`local`, `central`), `uses` (`code_agent`, `product`,
  `batch`). `accountProblems` and `accountAllows` apply the load-time rules: a subscription account is
  local only, and an account is usable only on its own plane.

Adapters belong to the host: the daemon brings files and `config.json`, a server brings a database
and a shared cache.
