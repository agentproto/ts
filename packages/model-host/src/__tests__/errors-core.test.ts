import { describe, expect, it } from "vitest"
import {
  ERROR_CODES,
  ERROR_SPECS,
  ModelHostError,
  advancesFallback,
  catalogCost,
  classifyProviderSignal,
  isErrorCode,
  locationAllows,
  resourceKey,
  stricterDataClass,
} from "../index"

describe("closed error list", () => {
  it("contains exactly the required typed codes", () => {
    for (const c of ["wake_in_progress", "quota_exceeded", "host_queue_timeout", "standby_interrupted", "unqualified_target"]) {
      expect(isErrorCode(c)).toBe(true)
    }
    expect(isErrorCode("whatever")).toBe(false)
    expect(ERROR_CODES.length).toBe(Object.keys(ERROR_SPECS).length)
  })

  it("only capacity, quota and provider-down families advance the fallback ladder", () => {
    for (const code of ERROR_CODES) {
      const s = ERROR_SPECS[code]
      const expected = ["capacity", "quota", "provider_down"].includes(s.family) && code !== "standby_interrupted"
      expect(advancesFallback(code), code).toBe(expected)
    }
  })

  it("budget, rule, credentials, invalid and wake never advance", () => {
    for (const c of ["budget_exceeded", "policy_violation", "unqualified_target", "data_class_forbidden", "credentials_invalid", "invalid_request", "wake_in_progress"] as const) {
      expect(advancesFallback(c)).toBe(false)
    }
  })

  it("wake_in_progress is 503 and retries the same target; quota is 402", () => {
    expect(ERROR_SPECS.wake_in_progress.httpStatus).toBe(503)
    expect(ERROR_SPECS.wake_in_progress.retrySameTarget).toBe(true)
    expect(ERROR_SPECS.quota_exceeded.httpStatus).toBe(402)
  })

  it("ModelHostError carries code, spec, retry-after and cause", () => {
    const cause = new Error("x")
    const e = new ModelHostError("wake_in_progress", { retryAfterSeconds: 30, cause })
    expect(e.code).toBe("wake_in_progress")
    expect(e.retryAfterSeconds).toBe(30)
    expect(e.spec.family).toBe("wake")
    expect(e.cause).toBe(cause)
  })
})

describe("classifyProviderSignal (shapes measured in S1)", () => {
  it("402 quota exceeded", () => {
    expect(classifyProviderSignal({ status: 402, message: "request error: 402: quota exceeded, please contact us" }).code).toBe("quota_exceeded")
  })
  it("no host", () => {
    expect(
      classifyProviderSignal({ message: "Warning: 1 replica(s) are still looking for an available host (ranked 1 over 3 in the waiting queue)" }).code,
    ).toBe("capacity_unavailable")
  })
  it("503 + retry-after from a sleeping target is a wake, not a failure", () => {
    const e = classifyProviderSignal({ status: 503, retryAfterSeconds: 30 })
    expect(e.code).toBe("wake_in_progress")
    expect(e.retryAfterSeconds).toBe(30)
  })
  it("502 is a wake only when the driver says the target is waking; otherwise provider down", () => {
    expect(classifyProviderSignal({ status: 502, waking: true }).code).toBe("wake_in_progress")
    expect(classifyProviderSignal({ status: 502 }).code).toBe("provider_unavailable")
  })
  it("platform interruption code", () => {
    expect(classifyProviderSignal({ code: "APP_INTERRUPTED_BY_PLATFORM" }).code).toBe("standby_interrupted")
  })
  it("auth, invalid, 5xx", () => {
    expect(classifyProviderSignal({ status: 401 }).code).toBe("credentials_invalid")
    expect(classifyProviderSignal({ status: 400 }).code).toBe("invalid_request")
    expect(classifyProviderSignal({ status: 500 }).code).toBe("provider_unavailable")
  })
  it("keeps the target id", () => {
    expect(classifyProviderSignal({ status: 500 }, "t1").targetId).toBe("t1")
  })
})

describe("kernel types", () => {
  it("catalogCost: 1.55 EUR/h for 9 min 5 s", () => {
    expect(catalogCost(1.55, 545)).toBeCloseTo(0.234653, 5)
    expect(() => catalogCost(-1, 10)).toThrow(RangeError)
  })
  it("data class propagation takes the stricter class", () => {
    expect(stricterDataClass("open", "restricted")).toBe("restricted")
    expect(stricterDataClass("internal", "open")).toBe("internal")
    expect(stricterDataClass("restricted", "restricted")).toBe("restricted")
  })
  it("location: france < eu < any", () => {
    expect(locationAllows("france", "france")).toBe(true)
    expect(locationAllows("france", "eu")).toBe(false)
    expect(locationAllows("eu", "france")).toBe(true)
    expect(locationAllows("eu", "other")).toBe(false)
    expect(locationAllows("any", "other")).toBe(true)
  })
  it("resourceKey is stable", () => {
    expect(resourceKey({ provider: "p", kind: "deployment", id: "x", reserve: "r1" })).toBe("p:r1:deployment:x")
    expect(resourceKey({ provider: "p", kind: "job", id: "y" })).toBe("p:-:job:y")
  })
})
