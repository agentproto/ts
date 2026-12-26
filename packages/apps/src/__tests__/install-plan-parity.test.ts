import { describe, expect, it } from "vitest"
import { describeApplied, describePlan, errorSentence, planNeedsAgreement } from "../store/ui/render.js"
import type { InstallPlanRow } from "../store/ui/types.js"

/**
 * The same plans, with the same expected answers, as `packages/cli/src/__tests__/app-install-plan.test.ts`
 * ("parity with the panel"): the panel and the CLI decide alike on what needs an agreement and say alike what a
 * plan that cannot be installed is stopped by.
 */
const PLANS: { name: string; plan: InstallPlanRow; needsAgreement: boolean }[] = [
  { name: "an app that adds nothing", plan: { root: "@acme/app", installable: true, steps: [{ appId: "@acme/app" }] } as InstallPlanRow, needsAgreement: false },
  {
    name: "an app with a dependency",
    plan: { root: "@acme/app", installable: true, steps: [{ appId: "@acme/base" }, { appId: "@acme/app" }], planToken: "t" } as InstallPlanRow,
    needsAgreement: true,
  },
  {
    name: "a problem about a dependency",
    plan: { root: "@acme/app", installable: false, steps: [], problems: [{ code: "not-found", appId: "@acme/base", message: "No catalog lists base." }] } as InstallPlanRow,
    needsAgreement: true,
  },
  {
    name: "a problem about the app itself (a cycle on itself)",
    plan: { root: "@acme/app", installable: false, steps: [{ appId: "@acme/app" }], problems: [{ code: "cycle", appId: "@acme/app", message: "Dependency cycle: @acme/app -> @acme/app." }] } as InstallPlanRow,
    needsAgreement: true,
  },
  {
    name: "a one-app plan with a warning",
    plan: { root: "@acme/app", installable: true, steps: [{ appId: "@acme/app" }], planToken: "t", warnings: ["The catalog could only be read from an old copy."] } as InstallPlanRow,
    needsAgreement: true,
  },
]

describe("install plan: parity with the CLI", () => {
  for (const { name, plan, needsAgreement } of PLANS) {
    it(`${name}: needs an agreement = ${needsAgreement}`, () => {
      expect(planNeedsAgreement(plan)).toBe(needsAgreement)
    })
  }

  it("a plan that cannot be installed is shown with its problem", () => {
    const text = describePlan(PLANS[3]!.plan)
    expect(text).toContain("@acme/app cannot be installed yet:")
    expect(text).toContain("Dependency cycle: @acme/app -> @acme/app.")
    expect(text).toContain("Nothing was installed.")
  })

  it("the daemon's sentence is taken out of an error answer, and a success names the folders set aside", () => {
    expect(errorSentence('{"error":"app_install_plan: catalog unreachable"}')).toBe("app_install_plan: catalog unreachable")
    expect(errorSentence("plain")).toBe("plain")
    expect(describeApplied({ installed: [{ appId: "@acme/a" }, { appId: "@acme/b" }] })).toBe("Installed @acme/a, @acme/b.")
    expect(describeApplied({ installed: [{ appId: "@acme/a" }], setAside: ["/apps/a.old-1"] })).toBe(
      "Installed @acme/a. Folders of an earlier installation, set aside and still there: /apps/a.old-1.",
    )
    expect(describeApplied({ installed: [], skipped: [{ appId: "@acme/a" }, { appId: "@acme/b" }] })).toBe("Nothing to install: @acme/a, @acme/b already installed.")
    expect(describeApplied({ installed: [], skipped: [] })).toBe("Nothing was installed.")
  })

  it("a one-app plan with a warning shows it in the dialog", () => {
    expect(describePlan(PLANS[4]!.plan)).toContain("Warning: The catalog could only be read from an old copy.")
  })
})
