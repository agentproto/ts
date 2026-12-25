import { describe, expect, it } from "vitest"
import type { PlanStep } from "../dependency-plan.js"
import { runInstallPreflight, type InstallPreflightCheck } from "../preflight.js"

const step = (appId: string, extra: Partial<PlanStep> = {}): PlanStep => ({
  appId,
  source: { kind: "dir", dir: `/apps/${appId}` },
  origin: "local directory",
  requiredBy: [],
  ranges: [],
  ...extra,
})
const steps = [step("@acme/base"), step("@acme/app")]

describe("runInstallPreflight", () => {
  it("returns nothing with no check", async () => {
    expect(await runInstallPreflight(steps, [], { phase: "plan" })).toEqual([])
  })

  it("collects every refusal of every check, with the code the check chose", async () => {
    const a: InstallPreflightCheck = async () => [{ appId: "@acme/base", code: "acme-denied", reason: "not allowed" }]
    const b: InstallPreflightCheck = async () => [{ appId: "@acme/app", code: "acme-other", reason: "also not" }]
    expect(await runInstallPreflight(steps, [a, b], { phase: "apply" })).toEqual([
      { appId: "@acme/base", code: "acme-denied", reason: "not allowed" },
      { appId: "@acme/app", code: "acme-other", reason: "also not" },
    ])
  })

  it("hands each check every step with its catalog entry, version and catalog address", async () => {
    const entry = { appId: "@acme/app", license: { kind: "paid" as const }, source: { kind: "agentapp" as const, url: "https://e.test/a.agentapp", sha256: "a".repeat(64), version: "1.0.0" } }
    let seen: readonly PlanStep[] = []
    const check: InstallPreflightCheck = async s => {
      seen = s
      return []
    }
    await runInstallPreflight([step("@acme/app", { entry, version: "1.0.0", catalogUrl: "https://c.test/catalog.json" })], [check], { phase: "plan" })
    expect(seen[0]).toMatchObject({ version: "1.0.0", catalogUrl: "https://c.test/catalog.json", entry: { license: { kind: "paid" } } })
  })

  it("a check that throws refuses the requested app with preflight-error, without its message", async () => {
    const boom: InstallPreflightCheck = async () => {
      throw new Error("secret detail")
    }
    const out = await runInstallPreflight(steps, [boom], { phase: "plan" })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ appId: "@acme/app", code: "preflight-error" })
    expect(JSON.stringify(out)).not.toContain("secret detail")
  })
})
