import { describe, expect, it } from "vitest"
import {
  DEFAULT_LEASE_STRATEGY,
  LeaseBook,
  ModelHostError,
  RELAY_PLACEHOLDER_PREFIX,
  assertNoCredentials,
  createRelayTransport,
  leaseMetricText,
  planHold,
  redactHeaders,
  type FetchLike,
} from "../index"

const T0 = Date.UTC(2026, 11, 10)
const S = DEFAULT_LEASE_STRATEGY

describe("lease strategy", () => {
  it("encodes what was measured: pings must beat the measured interruption, and the hold is layered", () => {
    expect(S.holdMinReplicas).toBe(1)
    expect(S.metric.enabled).toBe(true)
    expect(S.metric.name).toBe("lease_alive")
    expect(S.wakePingSeconds * 5).toBeLessThan(S.measured.interruptedDuringStartSeconds)
    expect(S.measured.interruptedDuringStartSeconds).toBe(228)
    expect(S.hardStopAfterIdleSeconds).toBeGreaterThan(S.measured.metricStandbyAfterExpirySeconds)
  })
})

describe("LeaseBook", () => {
  it("grants, lists active, expires, sweeps", () => {
    const b = new LeaseBook()
    b.grant({ id: "l1", deploymentId: "d", holder: "s", ttlSeconds: 60, nowMs: T0 })
    expect(b.active("d", T0 + 59_000)).toHaveLength(1)
    expect(b.active("d", T0 + 60_000)).toHaveLength(0)
    expect(b.sweep(T0 + 61_000).map(l => l.id)).toEqual(["l1"])
    expect(b.active("d", T0)).toHaveLength(0)
  })
  it("caps a lease at maxLeaseSeconds and caps renewals by total age", () => {
    const b = new LeaseBook()
    const l = b.grant({ id: "l", deploymentId: "d", holder: "h", ttlSeconds: 99 * 3600, nowMs: T0 })
    expect(l.expiresAtMs - T0).toBe(S.maxLeaseSeconds * 1000)
    const r = b.renew("l", 99 * 3600, T0 + 3600_000)!
    expect(r.expiresAtMs - T0).toBe(S.maxLeaseSeconds * 1000)
  })
  it("renew of an expired or unknown lease is refused; release works once", () => {
    const b = new LeaseBook()
    b.grant({ id: "l", deploymentId: "d", holder: "h", ttlSeconds: 10, nowMs: T0 })
    expect(b.renew("l", 10, T0 + 20_000)).toBeUndefined()
    expect(b.renew("nope", 10, T0)).toBeUndefined()
    expect(b.release("l")).toBe(true)
    expect(b.release("l")).toBe(false)
    expect(() => b.grant({ id: "x", deploymentId: "d", holder: "h", ttlSeconds: 0, nowMs: T0 })).toThrow(RangeError)
  })
  it("holdUntil is the latest expiry", () => {
    const b = new LeaseBook()
    b.grant({ id: "a", deploymentId: "d", holder: "h", ttlSeconds: 60, nowMs: T0 })
    b.grant({ id: "b", deploymentId: "d", holder: "h", ttlSeconds: 120, nowMs: T0 })
    expect(b.holdUntilMs("d", T0)).toBe(T0 + 120_000)
    expect(b.holdUntilMs("other", T0)).toBeUndefined()
  })
})

describe("planHold", () => {
  const alive = () => {
    const b = new LeaseBook()
    b.grant({ id: "a", deploymentId: "d", holder: "h", ttlSeconds: 600, nowMs: T0 })
    return b
  }
  it("live lease on a sleeping target: pin min replicas, metric on, ping", () => {
    const a = planHold(alive(), "d", T0, { phase: "standby", minReplicas: 0 })
    expect(a).toEqual([{ kind: "set_min_replicas", value: 1 }, { kind: "set_lease_metric", alive: true }, { kind: "wake_ping" }])
  })
  it("pings repeat while waking, but only when due", () => {
    const b = alive()
    const base = { phase: "queued" as const, minReplicas: 1, metricAlive: true }
    expect(planHold(b, "d", T0 + 5_000, { ...base, lastPingAtMs: T0 })).toEqual([])
    expect(planHold(b, "d", T0 + 10_000, { ...base, lastPingAtMs: T0 })).toEqual([{ kind: "wake_ping" }])
  })
  it("ready target with a live lease needs nothing more", () => {
    expect(planHold(alive(), "d", T0, { phase: "ready", minReplicas: 1, metricAlive: true })).toEqual([])
  })
  it("no lease: drop the pin and the metric at once", () => {
    const a = planHold(new LeaseBook(), "d", T0, { phase: "ready", minReplicas: 1, metricAlive: true, idleSinceMs: T0 })
    expect(a).toEqual([{ kind: "set_min_replicas", value: 0 }, { kind: "set_lease_metric", alive: false }])
  })
  it("no lease for the idle grace: hard stop", () => {
    const a = planHold(new LeaseBook(), "d", T0 + S.hardStopAfterIdleSeconds * 1000, {
      phase: "ready",
      minReplicas: 0,
      metricAlive: false,
      idleSinceMs: T0,
    })
    expect(a).toEqual([{ kind: "stop", reason: expect.stringContaining("no lease") }])
  })
  it("an already stopped target is not stopped again", () => {
    expect(planHold(new LeaseBook(), "d", T0 + 99_999_000, { phase: "stopped", minReplicas: 0, metricAlive: false, idleSinceMs: T0 })).toEqual([])
  })
  it("metric text is a Prometheus gauge", () => {
    expect(leaseMetricText(true)).toBe("# TYPE lease_alive gauge\nlease_alive 1\n")
    expect(leaseMetricText(false, "x")).toContain("x 0")
  })
})

describe("transport: no keys", () => {
  it("rejects credential headers from a driver, case-insensitively", () => {
    for (const h of ["Authorization", "x-api-key", "COOKIE", "Proxy-Authorization"]) {
      expect(() => assertNoCredentials({ method: "GET", path: "/", headers: { [h]: "v" } })).toThrow(ModelHostError)
    }
    expect(() => assertNoCredentials({ method: "GET", path: "/", headers: { accept: "x" } })).not.toThrow()
  })
  it("redacts credential header values for logs", () => {
    expect(redactHeaders({ Authorization: "Bearer real", accept: "a" })).toEqual({ Authorization: "[redacted]", accept: "a" })
  })
  it("the relay transport accepts only placeholder tokens", () => {
    const f: FetchLike = async () => ({ status: 200, headers: { forEach() {} }, text: async () => "{}" })
    expect(() => createRelayTransport({ relayBaseUrl: "http://r", placeholderToken: "sk-real-looking", fetchImpl: f })).toThrow(/placeholder/)
  })
  it("sends the placeholder, idempotency key and query; parses JSON and lowercases response headers", async () => {
    let seen: { url: string; headers: Record<string, string>; body?: string } | undefined
    const f: FetchLike = async (url, init) => {
      seen = { url, headers: init.headers, body: init.body }
      return { status: 503, headers: { forEach: cb => cb("30", "Retry-After") }, text: async () => '{"e":1}' }
    }
    const tr = createRelayTransport({ relayBaseUrl: "http://relay/", placeholderToken: `${RELAY_PLACEHOLDER_PREFIX}abc`, fetchImpl: f })
    const res = await tr.request({ method: "POST", path: "/v1/app", query: { a: "1" }, body: { x: 1 }, idempotencyKey: "k1" })
    expect(seen!.url).toBe("http://relay/v1/app?a=1")
    expect(seen!.headers.authorization).toBe(`Bearer ${RELAY_PLACEHOLDER_PREFIX}abc`)
    expect(seen!.headers["idempotency-key"]).toBe("k1")
    expect(seen!.body).toBe('{"x":1}')
    expect(res).toEqual({ status: 503, headers: { "retry-after": "30" }, body: { e: 1 } })
  })
  it("a failing fetch becomes network_error; a driver credential header is refused before any fetch", async () => {
    let called = 0
    const boom: FetchLike = async () => {
      called++
      throw new Error("down")
    }
    const tr = createRelayTransport({ relayBaseUrl: "http://r", placeholderToken: `${RELAY_PLACEHOLDER_PREFIX}z`, fetchImpl: boom })
    await expect(tr.request({ method: "GET", path: "/x" })).rejects.toMatchObject({ code: "network_error" })
    await expect(tr.request({ method: "GET", path: "/x", headers: { authorization: "k" } })).rejects.toMatchObject({ code: "invalid_request" })
    expect(called).toBe(1)
  })
  it("non-JSON bodies are kept as text, empty as undefined", async () => {
    const mk = (t: string) =>
      createRelayTransport({
        relayBaseUrl: "http://r",
        placeholderToken: `${RELAY_PLACEHOLDER_PREFIX}z`,
        fetchImpl: async () => ({ status: 200, headers: { forEach() {} }, text: async () => t }),
      })
    expect((await mk("plain").request({ method: "GET", path: "/" })).body).toBe("plain")
    expect((await mk("").request({ method: "GET", path: "/" })).body).toBeUndefined()
  })
})
