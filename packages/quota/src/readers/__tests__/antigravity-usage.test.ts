/**
 * Antigravity usage reader: parses `agy usage --json`'s multi-group shape
 * (two independent quota groups, each with a five-hour and a weekly bucket).
 * Every negative path is covered: untouched 1970 buckets, a stale structured
 * shape falling back to the text form, a CLI failure, and an unparseable
 * body. No real CLI is ever spawned here — `readUsageJson` is injected.
 */
import { describe, expect, it } from "vitest"
import type { QuotaProfile, QuotaReadFailure } from "../../types.js"
import {
  ANTIGRAVITY_USAGE_SOURCE,
  AntigravityUsageError,
  createAntigravityQuotaReader,
  quotaFromAntigravityUsageJson,
} from "../antigravity-usage.js"

const NOW = () => new Date("2026-12-03T12:00:00.000Z")

const PROFILE: QuotaProfile = {
  profileRef: "gemini-local",
  endpoint: "google",
  method: "oauth-bearer",
  source: "gemini",
}

const JSON_BODY = {
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.8324660062789917,
              reset_time: "2026-12-08T13:55:18Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.49382394552230835,
              reset_time: "2026-12-03T16:20:01Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
}

describe("quotaFromAntigravityUsageJson", () => {
  it("maps both groups × both windows to distinct, group-labelled window ids", () => {
    const status = quotaFromAntigravityUsageJson({ profileRef: "gemini-local", json: JSON_BODY, now: NOW })
    expect(status?.profileRef).toBe("gemini-local")
    expect(status?.basis).toBe("provider")
    expect(status?.source).toBe(ANTIGRAVITY_USAGE_SOURCE)
    expect(status?.asOf).toBe("2026-12-03T12:00:00.000Z")
    expect(status?.windows.map(w => [w.id, w.remainingPct])).toEqual([
      ["gemini-models-weekly", 83],
      ["gemini-models-5h", 49],
      ["claude-and-gpt-models-weekly", 100],
      ["claude-and-gpt-models-5h", 100],
    ])
  })

  it("keeps real reset times and omits the 1970 sentinel (untouched buckets)", () => {
    const status = quotaFromAntigravityUsageJson({ profileRef: "gemini-local", json: JSON_BODY, now: NOW })
    const byId = new Map(status?.windows.map(w => [w.id, w]))
    expect(byId.get("gemini-models-weekly")?.resetsAt).toBe("2026-12-08T13:55:18.000Z")
    expect(byId.get("gemini-models-5h")?.resetsAt).toBe("2026-12-03T16:20:01.000Z")
    expect(byId.get("claude-and-gpt-models-weekly")?.resetsAt).toBeUndefined()
    expect(byId.get("claude-and-gpt-models-5h")?.resetsAt).toBeUndefined()
  })

  it("clamps and rounds a remaining fraction", () => {
    const status = quotaFromAntigravityUsageJson({
      profileRef: "p",
      now: NOW,
      json: {
        command: { data: { groups: [{ name: "G", buckets: [{ id: "g-x", window: "x", remaining_fraction: 0.555 }] }] } },
      },
    })
    expect(status?.windows[0]?.remainingPct).toBe(56)
  })

  it("falls back to the tab-separated text form when the structured shape is absent", () => {
    const text = [
      "Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-08T13:55:18Z",
      "Gemini Models\tFive Hour Limit Remaining\t49%\t2026-12-03T16:20:01Z",
      "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    ].join("\n")
    const status = quotaFromAntigravityUsageJson({ profileRef: "p", json: text, now: NOW })
    expect(status?.windows.map(w => [w.id, w.remainingPct])).toEqual([
      ["gemini-models-weekly", 83],
      ["gemini-models-5h", 49],
      ["claude-and-gpt-models-weekly", 100],
      ["claude-and-gpt-models-5h", 100],
    ])
    expect(status?.windows[2]?.resetsAt).toBeUndefined()
  })

  it("returns undefined for an unrecognised payload instead of fabricating a window", () => {
    expect(quotaFromAntigravityUsageJson({ profileRef: "p", json: { hello: "world" }, now: NOW })).toBeUndefined()
    expect(quotaFromAntigravityUsageJson({ profileRef: "p", json: null, now: NOW })).toBeUndefined()
    expect(quotaFromAntigravityUsageJson({ profileRef: "p", json: 42, now: NOW })).toBeUndefined()
  })
})

describe("createAntigravityQuotaReader", () => {
  it("supports only the google endpoint", () => {
    const reader = createAntigravityQuotaReader({ readUsageJson: async () => undefined })
    expect(reader.supports(PROFILE)).toBe(true)
    expect(reader.supports({ ...PROFILE, endpoint: "anthropic" })).toBe(false)
  })

  it("returns a provider-basis status from the injected JSON", async () => {
    const failures: QuotaReadFailure[] = []
    const status = await createAntigravityQuotaReader({
      readUsageJson: async () => JSON_BODY,
    }).read(PROFILE, { now: NOW, reportFailure: f => failures.push(f) })
    expect(status?.windows).toHaveLength(4)
    expect(failures).toEqual([])
  })

  it("reports credential_missing when the CLI says it is not authenticated", async () => {
    const failures: QuotaReadFailure[] = []
    const status = await createAntigravityQuotaReader({
      readUsageJson: async () => {
        throw new AntigravityUsageError("credential_missing", "log in first")
      },
    }).read(PROFILE, { reportFailure: f => failures.push(f) })
    expect(status).toBeUndefined()
    expect(failures).toEqual([{ code: "credential_missing", message: "log in first" }])
  })

  it("reports provider_unreachable for an untyped throw, and never throws itself", async () => {
    const failures: QuotaReadFailure[] = []
    const status = await createAntigravityQuotaReader({
      readUsageJson: async () => {
        throw new Error("boom")
      },
    }).read(PROFILE, { reportFailure: f => failures.push(f) })
    expect(status).toBeUndefined()
    expect(failures[0]?.code).toBe("provider_unreachable")
  })

  it("reports provider_unreachable when the CLI produced no output", async () => {
    const failures: QuotaReadFailure[] = []
    const status = await createAntigravityQuotaReader({
      readUsageJson: async () => undefined,
    }).read(PROFILE, { reportFailure: f => failures.push(f) })
    expect(status).toBeUndefined()
    expect(failures[0]?.code).toBe("provider_unreachable")
  })

  it("reports no_usable_figures when the CLI returned an unrecognised payload", async () => {
    const failures: QuotaReadFailure[] = []
    const status = await createAntigravityQuotaReader({
      readUsageJson: async () => ({ nope: true }),
    }).read(PROFILE, { reportFailure: f => failures.push(f) })
    expect(status).toBeUndefined()
    expect(failures[0]?.code).toBe("no_usable_figures")
  })
})
