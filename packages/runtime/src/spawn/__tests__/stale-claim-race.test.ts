/**
 * `dropStaleClaim` — the settled-claim re-check of `claimSpawnIdempotency`
 * (#3648).
 *
 * Kept as its own suite because the interesting case is a race: two retries
 * reach the check while the claim they see is dead, and the check awaits. A
 * pure unit test parks both of them inside that await instead of hoping for
 * the interleaving, which a full `spawnAgentSession` run rarely produces.
 */

import { describe, expect, it } from "vitest"
import type { SessionDescriptor, SessionsRegistry } from "../../sessions/contract.js"
import type { SpawnAgentSessionResult } from "../session-spawn.js"
import type { SpawnClaim } from "../session-spawn/spawn-helpers.js"
import { dropStaleClaim } from "../session-spawn/spawn-steps-launch.js"

const okResult = (id: string): SpawnAgentSessionResult =>
  ({ ok: true, descriptor: { id, status: "running" } as SessionDescriptor })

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

const settled = (id: string): SpawnClaim => ({ result: Promise.resolve(okResult(id)), resolvedAt: 1 })

describe("dropStaleClaim — the settled-claim liveness re-check (#3648)", () => {
  it("keeps an in-flight claim untouched — it is never even judged", async () => {
    const claims = new Map<string, SpawnClaim>([["k", { result: new Promise(() => {}) }]])
    const { registry, getEntered } = gatedRegistry({})
    const back = await dropStaleClaim(claims, "k", registry as never)
    expect(back).toEqual({ claim: claims.get("k"), staleDropped: false })
    expect(claims.has("k")).toBe(true)
    expect(getEntered()).toBe(0)
  })

  it("keeps a settled claim whose session is still live", async () => {
    const claims = new Map<string, SpawnClaim>([["k", settled("sess_live")]])
    const { registry, release } = gatedRegistry({ sess_live: "running" })
    const pending = dropStaleClaim(claims, "k", registry as never)
    release()
    await pending
    expect(claims.has("k")).toBe(true)
  })

  it("drops a settled claim whose session died, so the caller spawns fresh", async () => {
    const claims = new Map<string, SpawnClaim>([["k", settled("sess_dead")]])
    const { registry, release } = gatedRegistry({ sess_dead: "killed" })
    const pending = dropStaleClaim(claims, "k", registry as never)
    release()
    expect(await pending).toEqual({ claim: undefined, staleDropped: true })
    expect(claims.has("k")).toBe(false)
  })

  it("two concurrent retries on one dead claim: exactly one drops it, the other joins the replacement", async () => {
    // The review's scenario: the check awaits, so both retries are inside it
    // at the same moment, both having read the SAME dead claim.
    const dead = settled("sess_dead")
    const claims = new Map<string, SpawnClaim>([["k", dead]])
    const { registry, release, waitUntilEntered } = gatedRegistry({ sess_dead: "exited" })

    const first = dropStaleClaim(claims, "k", registry as never)
    const second = dropStaleClaim(claims, "k", registry as never)
    await waitUntilEntered(2)

    // While both are parked, the winner of the real code path installs its
    // fresh claim under the same key.
    const replacement = settled("sess_new")
    claims.set("k", replacement)
    release()

    const results = await Promise.all([first, second])
    // Neither call may drop the replacement the other installed, and neither
    // may think it won the slot (that would mean a second spawn).
    expect(claims.get("k")).toBe(replacement)
    expect(results).toEqual([
      { claim: replacement, staleDropped: false },
      { claim: replacement, staleDropped: false },
    ])
  })

  it("two concurrent retries on one dead claim, with NO injected replacement: exactly one wins the slot", async () => {
    // The natural ordering the review called out: the winner deletes the dead
    // claim synchronously and only installs its replacement on the next turn
    // of the loop. The loser must see `staleDropped: false` here, so it never
    // treats the empty slot as its own and spawns a second session.
    const claims = new Map<string, SpawnClaim>([["k", settled("sess_dead")]])
    const { registry, release, waitUntilEntered } = gatedRegistry({ sess_dead: "killed" })

    const first = dropStaleClaim(claims, "k", registry as never)
    const second = dropStaleClaim(claims, "k", registry as never)
    await waitUntilEntered(2)
    release()

    const results = await Promise.all([first, second])
    expect(results.filter(r => r.staleDropped)).toHaveLength(1)
    expect(results.filter(r => !r.staleDropped && r.claim === undefined)).toHaveLength(1)
    expect(claims.has("k")).toBe(false)
  })

  it("the loser of the race never deletes a claim it did not judge", async () => {
    const dead = settled("sess_dead")
    const claims = new Map<string, SpawnClaim>([["k", dead]])
    const { registry, release, waitUntilEntered } = gatedRegistry({ sess_dead: "error" })

    const first = dropStaleClaim(claims, "k", registry as never)
    await waitUntilEntered(1)
    // Second retry replaces the key BEFORE the first one resumes.
    const replacement = settled("sess_new")
    claims.set("k", replacement)
    release()

    expect(await first).toEqual({ claim: replacement, staleDropped: false })
    expect(claims.get("k")).toBe(replacement)
  })
})
