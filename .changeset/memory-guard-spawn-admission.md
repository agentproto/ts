---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Opt-in memory guard for small Linux hosts, both parts off by default. `AGENTPROTO_MEMORY_GUARD_ADMISSION=1` defers a new `agent_start` (code `capacity_deferred`, HTTP 503, with a reason and `retryAfterMs`) when available memory minus the share reserved for spawns still starting is below the floor, or at a live-session cap; the check runs after validation and the idempotency/dedupe claim (a retry gets its session back, never a deferral), and each accepted spawn reserves memory until a TTL (a fresh agent's memory ramps up after it starts), so simultaneous starts do not all pass on the same reading; the 503 carries `Retry-After`. `AGENTPROTO_MEMORY_GUARD_CRITICAL_STOP=1` runs a daemon timer that reads only `/proc/meminfo` every few seconds and, at the critical level (or when the drain rate would reach it within seconds), stops one working child session the resumable way (`endedReason: "memory-guard-stopped"`, history kept) and tells its supervisor why. `host health` memory-pressure can now reach CRIT on a host with no swap.
