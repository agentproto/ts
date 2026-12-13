import { describe, expect, it } from "vitest"
import { LeaseBook, RestBook, ensureReady, planPlacement, isQualified, wakeWithFallback, type Availability, type Rung } from "../index"
import { FakeClock, FakeDriver, type FakeBehavior } from "../testing"
import { KEY, RULE, ctx, target } from "./fixtures"

const A = target({ id: "rung-a", hostWaitSeconds: 900, startTimeoutSeconds: 120 })
const B = target({ id: "rung-b", reserve: "r2" })

function setup(behaviors: Record<string, FakeBehavior>, targets = [A, B], restOpts: Record<string, number> = {}) {
  const clock = new FakeClock()
  const driver = new FakeDriver(clock, behaviors)
  const book = new LeaseBook()
  const rests = new RestBook()
  const plan = planPlacement({ ...RULE, queueTimeoutSeconds: 1500 }, targets, ctx())
  const run = () =>
    wakeWithFallback({
      plan,
      rests,
      nowMs: () => clock.nowMs(),
      attempt: async (rung, info) => {
        book.grant({ id: `l-${rung.target.id}`, deploymentId: rung.target.id, holder: "s", ttlSeconds: 86_400, nowMs: clock.nowMs() })
        await ensureReady({
          driver, target: rung.target, book, clock, requestId: "r", queueTimeoutSeconds: 1500, hasNextRung: info.hasNextRung,
        })
      },
      cancel: async (rung: Rung) => {
        await driver.cancelPending(rung.target)
        book.release(`l-${rung.target.id}`)
      },
      ...restOpts,
    })
  return { clock, driver, rests, run }
}

describe("hostWaitSeconds", () => {
  it("a queued rung is left after hostWaitSeconds (900), not after the full queue limit (1500)", async () => {
    const s = setup({ "rung-a": { kind: "ok", queueSeconds: 1400 }, "rung-b": { kind: "ok" } })
    const t0 = s.clock.nowMs()
    const out = await s.run()
    expect(out.rung.target.id).toBe("rung-b")
    expect(out.trace[0]).toMatchObject({ targetId: "rung-a", outcome: "host_queue_timeout" })
    const waitedA = (out.trace[0]!.endedAtMs - t0) / 1000
    expect(waitedA).toBeGreaterThanOrEqual(900)
    expect(waitedA).toBeLessThan(1200)
    expect(s.driver.stats(A).cancels).toBe(1)
  })

  it("the last rung keeps the full queue limit", async () => {
    const s = setup({ "rung-a": { kind: "ok", queueSeconds: 1400, startSeconds: 10 } }, [A])
    const out = await s.run()
    expect(out.rung.target.id).toBe("rung-a")
  })
})

describe("startTimeoutSeconds", () => {
  it("a machine stuck in starting is stopped after the bound, then the ladder advances", async () => {
    const s = setup({ "rung-a": { kind: "ok", initSeconds: 10, startSeconds: 100_000 }, "rung-b": { kind: "ok" } })
    const t0 = s.clock.nowMs()
    const out = await s.run()
    expect(out.rung.target.id).toBe("rung-b")
    expect(out.trace[0]).toMatchObject({ targetId: "rung-a", outcome: "provider_unavailable" })
    expect(s.driver.stats(A).stops).toBeGreaterThanOrEqual(1)
    expect(s.driver.stats(A).phase).toBe("stopped")
    const waitedA = (out.trace[0]!.endedAtMs - t0) / 1000
    expect(waitedA).toBeGreaterThanOrEqual(120)
    expect(waitedA).toBeLessThan(200)
  })
})

describe("rest by cause", () => {
  it("a queue timeout rests 300 s, a capacity refusal 1800 s, by default", async () => {
    const q = setup({ "rung-a": { kind: "ok", queueSeconds: 1400 }, "rung-b": { kind: "ok" } })
    const now = (await q.run()).trace[0]!.endedAtMs
    expect(q.rests.isResting("prov-a/r1/l40s", now + 290_000)).toBe(true)
    expect(q.rests.isResting("prov-a/r1/l40s", now + 310_000)).toBe(false)

    const c = setup({ "rung-a": { kind: "quota_exceeded" }, "rung-b": { kind: "ok" } })
    const n2 = (await c.run()).trace[0]!.endedAtMs
    expect(c.rests.isResting("prov-a/r1/l40s", n2 + 1700_000)).toBe(true)
    expect(c.rests.isResting("prov-a/r1/l40s", n2 + 1900_000)).toBe(false)
  })

  it("a lone restSeconds applies to every cause, as before", async () => {
    const c = setup({ "rung-a": { kind: "quota_exceeded" }, "rung-b": { kind: "ok" } }, [A, B], { restSeconds: 600 })
    const n = (await c.run()).trace[0]!.endedAtMs
    expect(c.rests.isResting("prov-a/r1/l40s", n + 590_000)).toBe(true)
    expect(c.rests.isResting("prov-a/r1/l40s", n + 610_000)).toBe(false)
  })

  it("short and long rests survive a restart through snapshot / restore", () => {
    const book = new RestBook()
    book.rest("p/a/x", 1_000_000 + 300_000)
    book.rest("p/a/y", 1_000_000 + 1_800_000)
    const reloaded = new RestBook()
    reloaded.restore(JSON.parse(JSON.stringify(book.snapshot())))
    expect(reloaded.resting(1_000_000 + 200_000)).toEqual(new Set(["p/a/x", "p/a/y"]))
    expect(reloaded.resting(1_000_000 + 400_000)).toEqual(new Set(["p/a/y"]))
    expect(reloaded.resting(1_000_000 + 2_000_000).size).toBe(0)
  })
})

describe("qualification by digest", () => {
  const q = (image: string) => ({ ...KEY, image })
  const t = target({ id: "t", qualified: [q("registry-a.example/x@sha256:abc")] })

  it("compares the digest alone when both sides carry one", () => {
    expect(isQualified(t, q("registry-b.example/x@sha256:abc"))).toBe(true)
    expect(isQualified(t, q("registry-b.example/x@sha256:def"))).toBe(false)
  })
  it("falls back to string equality when a side has no digest", () => {
    expect(isQualified(t, q("registry-b.example/x:tag"))).toBe(false)
    const tagged = target({ id: "u", qualified: [q("registry-a.example/x:tag")] })
    expect(isQualified(tagged, q("registry-a.example/x:tag"))).toBe(true)
    expect(isQualified(tagged, q("registry-b.example/x@sha256:abc"))).toBe(false)
  })
  it("requireDigest refuses an image without a digest, even an identical string", () => {
    const strict = target({ id: "s", requireDigest: true, qualified: [q("registry-a.example/x:tag")] })
    expect(isQualified(strict, q("registry-a.example/x:tag"))).toBe(false)
    const strictDigest = target({ id: "s2", requireDigest: true, qualified: [q("registry-a.example/x@sha256:abc")] })
    expect(isQualified(strictDigest, q("registry-b.example/x@sha256:abc"))).toBe(true)
  })
})

describe("availability", () => {
  const T1 = target({ id: "t1", catalogEurPerHour: 1 })
  const T2 = target({ id: "t2", reserve: "r2", catalogEurPerHour: 2 })
  const plan = (availability?: Record<string, Availability>) =>
    planPlacement(RULE, [T1, T2], ctx({ availability })).ladder.map(r => r.target.id)

  it("a shortage rung goes behind an unknown one but is not excluded", () => {
    expect(plan()).toEqual(["t1", "t2"])
    expect(plan({ t1: "shortage", t2: "unknown" })).toEqual(["t2", "t1"])
    expect(plan({ t1: "scarce" })).toEqual(["t1", "t2"])
  })
})
