/**
 * The spawn-claim slot (#3648, and the reviews that followed).
 *
 * The rule under test is one sentence: the read of the claim map and the
 * install of a placeholder happen in ONE synchronous section, with no `await`
 * between them. Everything else — a dead target, a holder that fails — must
 * leave the losers joining a claim instead of spawning a second session.
 *
 * These are unit tests on purpose: they park two callers inside the only
 * await the path has (the liveness check), which a full `spawnAgentSession`
 * run rarely produces on demand. The end-to-end shape is covered separately
 * in `session-spawn.test.ts` (two concurrent fresh spawns, two concurrent
 * retries after a dead target).
 */

import { describe, expect, it } from "vitest"
import type { SessionDescriptor, SessionsRegistry } from "../../sessions/contract.js"
import type { SpawnClaim } from "../session-spawn/spawn-helpers.js"
import { claimSlot, takeoverDeadClaim } from "../session-spawn/spawn-steps-launch.js"

const okResult = (id: string) => ({ ok: true as const, descriptor: { id, status: "running" } as SessionDescriptor })

const settled = (id: string): SpawnClaim => ({ result: Promise.resolve(okResult(id)), resolvedAt: 1 })

/** A registry whose `get` resolves only once the test releases it. */
function gatedRegistry(statuses: Record<string, SessionDescriptor["status"]>) {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let entered = 0
  const registry = {
    get: async (id: string) => {
      entered++
      await gate
      return statuses[id] === undefined ? undefined : ({ id, status: statuses[id] } as SessionDescriptor)
    },
  }
  return {
    registry: registry as unknown as Pick<SessionsRegistry, "get">,
    release,
    getEntered: () => entered,
    waitUntilEntered: async (n: number) => {
      while (entered < n) await new Promise(r => setTimeout(r, 1))
    },
  }
}

describe("claimSlot — the synchronous read-and-take (#3648)", () => {
  it("installs a placeholder on a free slot, and every later caller joins that same claim", () => {
    const claims = new Map<string, SpawnClaim>()
    const first = claimSlot(claims, "k", undefined)
    const second = claimSlot(claims, "k", undefined)
    const third = claimSlot(claims, "k", undefined)

    expect("owned" in first).toBe(true)
    // The losers must never get their own claim: one intent, one session.
    expect("existing" in second && second.existing).toBe(claims.get("k"))
    expect("existing" in third && third.existing).toBe(claims.get("k"))
    expect(claims.size).toBe(1)
  })

  it("two concurrent fresh spawns (no await between them) collapse onto ONE claim", async () => {
    // The regression the review reported: with an await on the empty path,
    // both callers saw an empty map and both installed. Called synchronously
    // back to back, the second MUST find the first.
    const claims = new Map<string, SpawnClaim>()
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => claimSlot(claims, "k", 120_000)),
      Promise.resolve().then(() => claimSlot(claims, "k", 120_000)),
    ])
    const owners = [a, b].filter(s => "owned" in s)
    expect(owners).toHaveLength(1)
    expect(claims.size).toBe(1)
  })

  it("joins an in-flight claim rather than replacing it", () => {
    const inFlight: SpawnClaim = { result: new Promise(() => {}) }
    const claims = new Map<string, SpawnClaim>([["k", inFlight]])
    const slot = claimSlot(claims, "k", undefined)
    expect("existing" in slot && slot.existing).toBe(inFlight)
    expect(claims.get("k")).toBe(inFlight)
  })

  it("a failing owner drops its own claim, so the next caller takes the slot instead of blocking", async () => {
    const claims = new Map<string, SpawnClaim>()
    const owned = claimSlot(claims, "k", undefined)
    if (!("owned" in owned)) throw new Error("expected ownership")
    const joiner = claimSlot(claims, "k", undefined)
    if (!("existing" in joiner)) throw new Error("expected to join")

    owned.owned.settle({ ok: false, code: "agent_spawn_failed", message: "boot failed" })
    const joined = await joiner.existing.result
    expect(joined.ok).toBe(false)
    // A failed spawn is never cached: the slot is free again.
    expect(claims.has("k")).toBe(false)
    const next = claimSlot(claims, "k", undefined)
    expect("owned" in next).toBe(true)
  })
})

describe("takeoverDeadClaim — termination (#3648)", () => {
  it("a LIVE settled claim returns a final outcome (never a re-check loop)", async () => {
    // The hang: a live settled claim keeps `resolvedAt`, so a caller looping
    // on that field re-entered the check forever. `takeoverDeadClaim` must
    // answer once, with the claim to join.
    const live = settled("sess_live")
    const claims = new Map<string, SpawnClaim>([["k", live]])
    const slot = claimSlot(claims, "k", undefined)
    if (!("existing" in slot)) throw new Error("expected to join")
    expect(slot.existing.resolvedAt).toBeDefined() // would have re-looped

    const { registry, release } = gatedRegistry({ sess_live: "running" })
    const pending = takeoverDeadClaim(claims, "k", slot.existing, undefined, registry as never)
    release()
    const outcome = await pending
    expect("existing" in outcome && outcome.existing).toBe(live)
    expect("owned" in outcome).toBe(false)
  })
})

describe("takeoverDeadClaim — a settled claim whose session died (#3648)", () => {
  it("keeps a claim whose session is still live", async () => {
    const dead = settled("sess_live")
    const claims = new Map<string, SpawnClaim>([["k", dead]])
    const { registry, release } = gatedRegistry({ sess_live: "running" })
    const pending = takeoverDeadClaim(claims, "k", dead, undefined, registry as never)
    release()
    expect(await pending).toEqual({ existing: dead })
    expect(claims.get("k")).toBe(dead)
  })

  it("swaps a dead claim for exactly ONE placeholder, and the concurrent caller joins it", async () => {
    const dead = settled("sess_dead")
    const claims = new Map<string, SpawnClaim>([["k", dead]])
    const { registry, release, waitUntilEntered } = gatedRegistry({ sess_dead: "killed" })

    const first = takeoverDeadClaim(claims, "k", dead, undefined, registry as never)
    const second = takeoverDeadClaim(claims, "k", dead, undefined, registry as never)
    await waitUntilEntered(2)
    release()

    const results = await Promise.all([first, second])
    const owners = results.filter(r => "owned" in r)
    expect(owners).toHaveLength(1)
    const installed = claims.get("k")
    expect(installed).toBeDefined()
    expect(installed).not.toBe(dead)
    // The loser joins the winner's placeholder — never its own.
    expect(results.filter(r => "existing" in r)).toEqual([{ existing: installed }])
  })

  it("joins a replacement a concurrent retry installed while this check awaited", async () => {
    const dead = settled("sess_dead")
    const claims = new Map<string, SpawnClaim>([["k", dead]])
    const { registry, release, waitUntilEntered } = gatedRegistry({ sess_dead: "exited" })

    const pending = takeoverDeadClaim(claims, "k", dead, undefined, registry as never)
    await waitUntilEntered(1)
    const replacement = claimSlot(claims, "k", undefined, dead)
    if (!("owned" in replacement)) throw new Error("expected ownership")
    release()

    expect(await pending).toEqual({ existing: claims.get("k") })
    expect(claims.get("k")).toBe(replacement.owned.claim)
  })
})
