import { describe, expect, it } from "vitest"
import { LeaseBook, RestBook, catalogCost, ensureReady, planPlacement, wakeWithFallback, traceOf, type Rung } from "../index"
import { FakeClock, FakeDriver, MEASURED, type FakeBehavior } from "../testing"
import { H100, H100_R2, L40S, RULE, ctx, target } from "./fixtures"

function setup(behaviors: Record<string, FakeBehavior>) {
  const clock = new FakeClock()
  const driver = new FakeDriver(clock, behaviors)
  const book = new LeaseBook()
  return { clock, driver, book }
}

const lease = (s: ReturnType<typeof setup>, t = L40S, ttl = 7200) =>
  s.book.grant({ id: `l-${t.id}`, deploymentId: t.id, holder: "session-1", ttlSeconds: ttl, nowMs: s.clock.nowMs() })

describe("fake driver: the platform behaves as measured", () => {
  it("a 503 + Retry-After while the target is not ready is a typed wake, not a failure", async () => {
    const s = setup({})
    await expect(s.driver.invoke(L40S, { alias: "a", requestId: "r", body: {} })).rejects.toMatchObject({
      code: "wake_in_progress",
      retryAfterSeconds: 30,
    })
  })

  it("the first wake pings are ignored (503) until repeated: one request alone wakes nothing", async () => {
    const s = setup({ [L40S.id]: { kind: "ignore_pings", ignored: 1 } })
    await expect(s.driver.wakePing(L40S, { requestId: "r" })).rejects.toMatchObject({ code: "wake_in_progress" })
    expect((await s.driver.state(L40S)).phase).toBe("standby")
    await s.driver.wakePing(L40S, { requestId: "r" })
    expect((await s.driver.state(L40S)).phase).toBe("initializing")
  })

  it("scripted quota, network and unqualified failures", async () => {
    const s = setup({ q: { kind: "quota_exceeded" }, n: { kind: "network_down" }, u: { kind: "unqualified" } })
    await expect(s.driver.wakePing(target({ id: "q" }), { requestId: "r" })).rejects.toMatchObject({ code: "quota_exceeded" })
    await expect(s.driver.wakePing(target({ id: "n" }), { requestId: "r" })).rejects.toMatchObject({ code: "network_error" })
    await expect(s.driver.state(target({ id: "n" }))).rejects.toMatchObject({ code: "network_error" })
    await expect(s.driver.wakePing(target({ id: "u" }), { requestId: "r" })).rejects.toMatchObject({ code: "unqualified_target" })
  })

  it("an unheld target is put back to standby 228 s after the last request, during a long start (the start is lost)", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, startSeconds: 600 } })
    await s.driver.wakePing(L40S, { requestId: "r" })
    s.clock.advance(227_000)
    expect((await s.driver.state(L40S)).phase).not.toBe("standby")
    s.clock.advance(2_000)
    const st = await s.driver.state(L40S)
    expect(st.phase).toBe("standby")
    expect(st.interrupted).toBe(true)
    expect((await s.driver.state(L40S)).interrupted).toBeUndefined()
  })

  it("pinning min replicas to 1 holds the target with no traffic", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, startSeconds: 100 } })
    await s.driver.wakePing(L40S, { requestId: "r" })
    await s.driver.setMinReplicas(L40S, 1)
    s.clock.advance(3600_000)
    expect((await s.driver.state(L40S)).phase).toBe("ready")
  })

  it("the lease metric holds ~254 s after it drops, with no pin and no traffic", async () => {
    const s = setup({ [L40S.id]: { kind: "ok_interruptible", interruptAfterSeconds: 120, initSeconds: 10, startSeconds: 10 } })
    await s.driver.wakePing(L40S, { requestId: "r" })
    await s.driver.setLeaseMetric!(L40S, true)
    s.clock.advance(1000_000)
    expect((await s.driver.state(L40S)).phase).toBe("ready")
    await s.driver.setLeaseMetric!(L40S, false)
    s.clock.advance(250_000)
    expect((await s.driver.state(L40S)).phase).toBe("ready")
    s.clock.advance(10_000)
    expect((await s.driver.state(L40S)).phase).toBe("standby")
  })

  it("only the time with a host is billed: a 57-minute queue costs nothing, the running time does", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, queueSeconds: MEASURED.hostQueueL40sSeconds, startSeconds: 252 } })
    await s.driver.wakePing(L40S, { requestId: "r" })
    await s.driver.setMinReplicas(L40S, 1)
    s.clock.advance((80 + MEASURED.hostQueueL40sSeconds) * 1000)
    expect(s.driver.runningSeconds(L40S)).toBe(0)
    // host acquired: the container start (252 s) and the serving time are billed
    s.clock.advance((252 + 545) * 1000)
    expect(s.driver.runningSeconds(L40S)).toBe(252 + 545)
    expect(catalogCost(L40S.catalogEurPerHour, s.driver.runningSeconds(L40S))).toBeCloseTo((1.55 * 797) / 3600, 4)
  })
})

describe("ensureReady: the S1 lessons in the wake loop", () => {
  it("WITHOUT the hold, a long start is interrupted (228 s) and reported as standby_interrupted", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, startSeconds: 600 } })
    // only a short-lived lease whose pins stop: simulate a client that pings once then leaves
    await s.driver.wakePing(L40S, { requestId: "r" })
    s.clock.advance(300_000)
    lease(s)
    await expect(
      ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 3600 }),
    ).rejects.toMatchObject({ code: "standby_interrupted" })
  })

  it("WITH the lease (pin + repeated pings + metric), the same long start completes", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, startSeconds: 600 } })
    lease(s)
    const r = await ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 3600 })
    expect(r.waitedSeconds).toBeGreaterThanOrEqual(680)
    expect(r.waitedSeconds).toBeLessThan(700)
    expect(r.pings).toBeGreaterThan(1)
    expect((await s.driver.state(L40S)).minReplicas).toBe(1)
    await expect(s.driver.invoke(L40S, { alias: "a", requestId: "r", body: {} })).resolves.toMatchObject({ status: 200 })
  })

  it("survives the measured 57 min 41 s host queue (queue limit 90 min)", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, queueSeconds: MEASURED.hostQueueL40sSeconds, startSeconds: 252 } })
    lease(s)
    const r = await ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 90 * 60 })
    expect(r.queuedSeconds).toBeGreaterThanOrEqual(MEASURED.hostQueueL40sSeconds - 5)
    expect(r.queuedSeconds).toBeLessThanOrEqual(MEASURED.hostQueueL40sSeconds + 5)
  })

  it("host_queue_timeout: gives up at the rule's limit and CANCELS the pending wake", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 80, queueSeconds: MEASURED.hostQueueL40sSeconds, startSeconds: 252 } })
    lease(s)
    await expect(
      ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 20 * 60 }),
    ).rejects.toMatchObject({ code: "host_queue_timeout" })
    const st = s.driver.stats(L40S)
    expect(st.cancels).toBe(1)
    expect(st.phase).toBe("standby")
  })

  it("repeats the ignored first pings (503 + Retry-After is not a failure) until the target wakes", async () => {
    const s = setup({ [L40S.id]: { kind: "ignore_pings", ignored: 2, initSeconds: 10, startSeconds: 10 } })
    lease(s)
    const r = await ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 600 })
    expect(r.pings).toBeGreaterThanOrEqual(3)
    expect(s.driver.stats(L40S).wakes).toBe(1)
    expect((await s.driver.state(L40S)).phase).toBe("ready")
  })

  it("quota, unqualified and network failures surface typed, never hang", async () => {
    for (const [kind, code] of [["quota_exceeded", "quota_exceeded"], ["unqualified", "unqualified_target"], ["network_down", "network_error"]] as const) {
      const s = setup({ [L40S.id]: { kind } })
      lease(s)
      await expect(
        ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 600 }),
      ).rejects.toMatchObject({ code })
    }
  })
})

describe("scenario: L40S full, then H100, then the second reserve, then back to the L40S at the next wake", () => {
  const targets = [L40S, H100, H100_R2]

  async function wake(s: ReturnType<typeof setup>, rests: RestBook, queueLimitSeconds = 20 * 60) {
    const plan = planPlacement({ ...RULE, queueTimeoutSeconds: queueLimitSeconds }, targets, ctx({ restingPairs: rests.resting(s.clock.nowMs()) }))
    const attempt = async (rung: Rung) => {
      lease(s, rung.target)
      await ensureReady({
        driver: s.driver,
        target: rung.target,
        book: s.book,
        clock: s.clock,
        requestId: "r",
        queueTimeoutSeconds: queueLimitSeconds,
      })
    }
    const cancel = async (rung: Rung) => {
      await s.driver.cancelPending(rung.target)
      s.book.release(`l-${rung.target.id}`)
    }
    return wakeWithFallback({ plan, attempt, cancel, rests, nowMs: () => s.clock.nowMs(), restSeconds: 600 })
  }

  it("walks the ladder, pays nothing while queueing, rests the failed pairs, and returns to the first rung next time", async () => {
    const s = setup({
      [L40S.id]: { kind: "ok", queueSeconds: MEASURED.hostQueueL40sSeconds },
      [H100.id]: { kind: "quota_exceeded" },
      [H100_R2.id]: { kind: "ok" },
    })
    const rests = new RestBook()

    const first = await wake(s, rests)
    expect(first.rung.target.id).toBe("a-h100-r2")
    expect(first.trace.map(t => [t.targetId, t.outcome])).toEqual([
      ["a-l40s", "host_queue_timeout"],
      ["a-h100", "quota_exceeded"],
      ["a-h100-r2", "ok"],
    ])
    // the queued L40S request was cancelled: it does not keep queueing (and billing) in parallel
    expect(s.driver.stats(L40S).cancels).toBe(1)
    expect(s.driver.stats(L40S).phase).toBe("standby")
    expect(s.driver.runningSeconds(L40S)).toBe(0)
    expect(rests.isResting("prov-a/r1/l40s", s.clock.nowMs())).toBe(true)
    expect(rests.isResting("prov-a/r1/h100", s.clock.nowMs())).toBe(true)
    expect(rests.isResting("prov-a/r2/h100", s.clock.nowMs())).toBe(false)

    // release everything; time passes; the rests expire
    await s.driver.stop(H100_R2)
    s.clock.advance(11 * 60_000)
    // the L40S has capacity again
    const s2 = { ...s, driver: new FakeDriver(s.clock, { [L40S.id]: { kind: "ok" }, [H100.id]: { kind: "quota_exceeded" }, [H100_R2.id]: { kind: "ok" } }) }
    const second = await wake(s2, rests)
    expect(second.rung.target.id).toBe("a-l40s")
    expect(second.trace.map(t => t.outcome)).toEqual(["ok"])
  })

  it("while a pair rests, the next wake skips it instead of paying to retry at once", async () => {
    const s = setup({ [L40S.id]: { kind: "quota_exceeded" }, [H100.id]: { kind: "ok" } })
    const rests = new RestBook()
    const a = await wake(s, rests)
    expect(a.rung.target.id).toBe("a-h100")
    await s.driver.stop(H100)
    s.clock.advance(60_000) // still within the 600 s rest
    const b = await wake(s, rests)
    expect(b.rung.target.id).toBe("a-h100")
    expect(b.trace.map(t => t.outcome)).toEqual(["ok"]) // L40S was filtered out of the plan, not retried
  })

  it("a network outage on the first rung falls back; a rule failure does not", async () => {
    const s = setup({ [L40S.id]: { kind: "network_down" }, [H100.id]: { kind: "ok" } })
    const out = await wake(s, new RestBook())
    expect(out.rung.target.id).toBe("a-h100")
    expect(out.trace[0]!.outcome).toBe("network_error")

    const s2 = setup({ [L40S.id]: { kind: "unqualified" }, [H100.id]: { kind: "ok" } })
    const err = await wake(s2, new RestBook()).catch(e => e)
    expect(err.code).toBe("unqualified_target")
    expect(traceOf(err).map(t => t.targetId)).toEqual(["a-l40s"]) // never fell back to a non-qualified route
    expect(s2.driver.stats(H100).wakes).toBe(0)
  })

  it("when every rung fails the last typed error is thrown with the full trace", async () => {
    const s = setup({ [L40S.id]: { kind: "quota_exceeded" }, [H100.id]: { kind: "quota_exceeded" }, [H100_R2.id]: { kind: "network_down" } })
    const err = await wake(s, new RestBook()).catch(e => e)
    expect(err.code).toBe("network_error")
    expect(traceOf(err).map(t => t.outcome)).toEqual(["quota_exceeded", "quota_exceeded", "network_error"])
  })

  it("an interrupted start is retried once on the same rung, then the pair rests and the ladder advances", async () => {
    const s = setup({ [L40S.id]: { kind: "ok_interruptible", interruptAfterSeconds: 5, initSeconds: 80, startSeconds: 600 }, [H100.id]: { kind: "ok" } })
    // the client does not hold (no pin): force the failure path through a custom attempt
    const rests = new RestBook()
    const plan = planPlacement(RULE, [L40S, H100], ctx())
    let calls = 0
    const out = await wakeWithFallback({
      plan,
      rests,
      nowMs: () => s.clock.nowMs(),
      cancel: async r => void (await s.driver.cancelPending(r.target)),
      attempt: async r => {
        calls++
        if (r.target.id === "a-l40s") throw (await import("../index")).classifyProviderSignal({ code: "APP_INTERRUPTED_BY_PLATFORM" }, r.target.id)
      },
    })
    expect(calls).toBe(3) // l40s, l40s retry, h100
    expect(out.trace.map(t => t.outcome)).toEqual(["standby_interrupted", "standby_interrupted", "ok"])
    expect(rests.isResting("prov-a/r1/l40s", s.clock.nowMs())).toBe(true)
  })

  it("budget and credential errors stop the wake at once, with no fallback spend", async () => {
    const plan = planPlacement(RULE, [L40S, H100], ctx())
    const { ModelHostError } = await import("../index")
    for (const code of ["budget_exceeded", "credentials_invalid", "invalid_request"] as const) {
      let calls = 0
      await expect(
        wakeWithFallback({
          plan,
          rests: new RestBook(),
          nowMs: () => 0,
          cancel: async () => {},
          attempt: async () => {
            calls++
            throw new ModelHostError(code)
          },
        }),
      ).rejects.toMatchObject({ code })
      expect(calls).toBe(1)
    }
  })

  it("unknown errors are treated as provider_unavailable and fall back", async () => {
    const plan = planPlacement(RULE, [L40S, H100], ctx())
    let n = 0
    const out = await wakeWithFallback({
      plan,
      rests: new RestBook(),
      nowMs: () => 0,
      cancel: async () => {},
      attempt: async () => {
        if (n++ === 0) throw new Error("boom")
      },
    })
    expect(out.rung.target.id).toBe("a-h100")
    expect(out.trace[0]!.outcome).toBe("provider_unavailable")
  })

  it("empty or all-resting ladder: capacity_unavailable", async () => {
    const rests = new RestBook()
    rests.rest("prov-a/r1/l40s", 1e15)
    const plan = { ladder: planPlacement(RULE, [L40S], ctx()).ladder, refusals: [] }
    await expect(
      wakeWithFallback({ plan, rests, nowMs: () => 0, cancel: async () => {}, attempt: async () => {} }),
    ).rejects.toMatchObject({ code: "capacity_unavailable" })
  })
})

describe("after the last lease: spend ends", () => {
  it("planHold + driver: the pin is dropped, then the hard stop ends the spend", async () => {
    const s = setup({ [L40S.id]: { kind: "ok", initSeconds: 10, startSeconds: 10 } })
    const l = lease(s, L40S, 120)
    await ensureReady({ driver: s.driver, target: L40S, book: s.book, clock: s.clock, requestId: "r", queueTimeoutSeconds: 600 })
    s.book.release(l.id)
    const { planHold } = await import("../index")
    const idle = s.clock.nowMs()
    const st = await s.driver.state(L40S)
    for (const a of planHold(s.book, L40S.id, s.clock.nowMs(), { phase: st.phase, minReplicas: st.minReplicas, metricAlive: true, idleSinceMs: idle })) {
      if (a.kind === "set_min_replicas") await s.driver.setMinReplicas(L40S, a.value)
      if (a.kind === "set_lease_metric") await s.driver.setLeaseMetric!(L40S, a.alive)
    }
    s.clock.advance(901_000)
    const stop = planHold(s.book, L40S.id, s.clock.nowMs(), { phase: "ready", minReplicas: 0, metricAlive: false, idleSinceMs: idle })
    expect(stop.some(a => a.kind === "stop")).toBe(true)
    await s.driver.stop(L40S)
    const run = s.driver.runningSeconds(L40S)
    s.clock.advance(3600_000)
    expect(s.driver.runningSeconds(L40S)).toBe(run) // nothing accrues after the stop
  })
})
