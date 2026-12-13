import { describe, it, expect } from "vitest"
import { EgressMeter } from "../egress-meter.js"
import { classifyGhArgs, GH_BUCKET_TABLE, GH_SUBCOMMANDS_USED } from "../gh-buckets.js"

describe("gh bucket table", () => {
  it("has an entry for every sub-command the daemon uses", () => {
    for (const c of GH_SUBCOMMANDS_USED) expect(GH_BUCKET_TABLE[c], c).toBeDefined()
    for (const c of GH_SUBCOMMANDS_USED) expect(classifyGhArgs(c.split(" ")).bucket, c).not.toBe("unknown")
  })
  it("classifies by sub-command and api path, skipping flags", () => {
    expect(classifyGhArgs(["pr", "view", "1", "-R", "o/r"]).bucket).toBe("graphql")
    expect(classifyGhArgs(["-R", "o/r", "pr", "diff", "1"]).bucket).toBe("core")
    expect(classifyGhArgs(["api", "graphql", "-f", "q=x"]).bucket).toBe("graphql")
    expect(classifyGhArgs(["api", "/repos/o/r/pulls/1"]).bucket).toBe("core")
    expect(classifyGhArgs(["api", "rate_limit"]).bucket).toBe("none")
  })
  it("counts an unknown sub-command in the unknown bucket", () => {
    expect(classifyGhArgs(["gist", "create"]).bucket).toBe("unknown")
  })
})

describe("EgressMeter", () => {
  it("ranks top callers per bucket within the window", () => {
    const m = new EgressMeter()
    const now = 1_000_000
    for (let i = 0; i < 3; i++) m.record({ source: "github", caller: "a", bucket: "core", status: "ok", at: now - 10 })
    m.record({ source: "github", caller: "b", bucket: "core", status: "error", at: now - 10 })
    m.record({ source: "github", caller: "old", bucket: "core", status: "ok", at: now - 10_000 })
    const r = m.report("github", 1000, { now })
    expect(r.total).toBe(4)
    expect(r.top[0]).toMatchObject({ caller: "a", count: 3 })
    expect(r.top[1]).toMatchObject({ caller: "b", errors: 1 })
  })
  it("computes the unattributed part against the provider, ignoring calls before the first reading", () => {
    const m = new EgressMeter()
    const reset = 5_000_000
    m.record({ source: "github", caller: "a", bucket: "core", status: "ok", at: 100 })
    m.reconcile("github", { core: { used: 50, limit: 5000, resetAt: reset } }, 200)
    for (let i = 0; i < 6; i++) m.record({ source: "github", caller: "a", bucket: "core", status: "ok", at: 300 })
    m.reconcile("github", { core: { used: 60, limit: 5000, resetAt: reset } }, 400)
    const u = m.report("github", 10_000, { now: 500 }).unattributed.core!
    expect(u).toMatchObject({ providerUsed: 10, counted: 6, unattributed: 4 })
    expect(u.share).toBeCloseTo(0.4)
  })
})

describe("EgressMeter retention", () => {
  it("clamps a window longer than retention and says so", () => {
    const m = new EgressMeter({ retentionMs: 1000 })
    const r = m.report("github", 5000, { now: 10_000 })
    expect(r.windowMs).toBe(1000)
    expect(r.requestedWindowMs).toBe(5000)
  })
})
