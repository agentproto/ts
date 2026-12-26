import { describe, expect, it } from "vitest"
import { describeApplied, describeApplyFailure, describeInstallPlan, isUnknownPlanTool, needsAgreement, parseInstallPlan, type InstallPlanView } from "../app-install-plan.js"

const chain: InstallPlanView = {
  root: "@acme/app",
  installable: true,
  planToken: "t",
  steps: [
    { appId: "@acme/base", version: "1.0.0", origin: "https://catalog.example/app-catalog.json", requiredBy: ["@acme/provider"] },
    { appId: "@acme/provider", version: "2.1.0", origin: "https://catalog.example/app-catalog.json", requiredBy: ["@acme/app"] },
    { appId: "@acme/app", version: "0.3.0", origin: "https://catalog.example/app-catalog.json", requiredBy: [] },
  ],
  alreadyInstalled: [{ appId: "@acme/util", version: "1.4.0" }],
  optional: [{ appId: "@acme/extra", state: "absent-from-catalog" }],
}

describe("describeInstallPlan", () => {
  it("lists the apps in order, where each comes from, what is installed and what is optional", () => {
    expect(describeInstallPlan(chain)).toEqual([
      "Install 3 apps:",
      "",
      "  @acme/app 0.3.0",
      "    From https://catalog.example/app-catalog.json",
      "",
      "Will also install",
      "  - @acme/base 1.0.0 (needed by @acme/provider)",
      "    From https://catalog.example/app-catalog.json",
      "  - @acme/provider 2.1.0 (needed by @acme/app)",
      "    From https://catalog.example/app-catalog.json",
      "",
      "Already installed",
      "  - @acme/util 1.4.0",
      "",
      "Optional (not installed by this action)",
      "  - @acme/extra (absent from catalog)",
    ])
  })

  it("a plan that cannot be installed lists its problems and says nothing was installed", () => {
    const loop: InstallPlanView = {
      root: "@acme/a",
      installable: false,
      steps: [],
      problems: [{ code: "cycle", message: "Dependency cycle: @acme/a -> @acme/b -> @acme/a.", path: ["@acme/a", "@acme/b", "@acme/a"] }],
    }
    expect(describeInstallPlan(loop)).toEqual([
      '"@acme/a" cannot be installed yet:',
      "  - Dependency cycle: @acme/a -> @acme/b -> @acme/a.",
      "Nothing was installed.",
    ])
  })
})

describe("needsAgreement", () => {
  it("an app that adds nothing keeps the usual install, with or without installed or optional ones", () => {
    expect(needsAgreement({ root: "@acme/app", installable: true, steps: [{ appId: "@acme/app" }] })).toBe(false)
    expect(needsAgreement({ ...chain, steps: [{ appId: "@acme/app" }] })).toBe(false)
  })
  it("another app to install, or a problem about another app, asks", () => {
    expect(needsAgreement(chain)).toBe(true)
    expect(needsAgreement({ root: "@acme/app", installable: false, steps: [], problems: [{ code: "not-found", appId: "@acme/base", message: "x" }] })).toBe(true)
  })
})

describe("parseInstallPlan / describeApplyFailure", () => {
  it("reads a plan, and nothing else", () => {
    expect(parseInstallPlan(JSON.stringify(chain))?.root).toBe("@acme/app")
    expect(parseInstallPlan(undefined)).toBeUndefined()
    expect(parseInstallPlan("not json")).toBeUndefined()
    expect(parseInstallPlan('{"error":"x"}')).toBeUndefined()
  })

  it("a failure says what was removed and what was left in place, in plain sentences", () => {
    const text = JSON.stringify({
      error: 'app_install_plan_apply: step 3 of 3 ("@acme/app") failed: boom. Removed again: @acme/provider, @acme/base. Nothing was installed.',
      errorCode: "step-failed",
      rolledBack: ["@acme/provider", "@acme/base"],
      dataKept: ["/data/base"],
      stateKept: ["/state/base"],
      setAside: ["/apps/notes.old-1a2b3c4d"],
    })
    expect(describeApplyFailure(text)).toEqual([
      'step 3 of 3 ("@acme/app") failed: boom. Removed again: @acme/provider, @acme/base. Nothing was installed.',
      "Data folders left where they are, nothing of yours was deleted: /data/base.",
      "State folders left where they are: /state/base.",
      "Folders of an earlier installation, set aside and still there: /apps/notes.old-1a2b3c4d.",
    ])
    expect(describeApplyFailure("plain text")).toEqual(["plain text"])
  })
})

describe("warnings, a stuck removal, the unknown tool", () => {
  it("warnings follow the plan, installable or not", () => {
    expect(describeInstallPlan({ ...chain, warnings: ["a source could not be read"] })).toContain("Warning: a source could not be read")
    const blocked: InstallPlanView = { root: "@acme/a", installable: false, steps: [], problems: [{ code: "not-found", message: "x" }], warnings: ["w"] }
    expect(describeInstallPlan(blocked)).toEqual(['"@acme/a" cannot be installed yet:', "  - x", "Warning: w", "Nothing was installed."])
  })

  it("a removal that could not be done is said, once", () => {
    const stuck = [{ appId: "@acme/provider", reason: "applied to a scope" }]
    // The daemon's sentence already names it: nothing is added.
    const said = JSON.stringify({ error: "app_install_plan_apply: step 2 of 2 failed: boom. Could not remove: @acme/provider (applied to a scope).", rollbackIncomplete: stuck })
    expect(describeApplyFailure(said)).toEqual(["step 2 of 2 failed: boom. Could not remove: @acme/provider (applied to a scope)."])
    // It did not: the sentence is added.
    const unsaid = JSON.stringify({ error: "app_install_plan_apply: step 2 of 2 failed: boom.", rollbackIncomplete: stuck })
    expect(describeApplyFailure(unsaid)).toEqual([
      "step 2 of 2 failed: boom.",
      "These apps are still installed: @acme/provider (applied to a scope).",
    ])
  })

  it("only the SDK's unknown-tool answer counts as an older daemon", () => {
    expect(isUnknownPlanTool("MCP error -32602: Tool app_install_plan not found")).toBe(true)
    expect(isUnknownPlanTool("app_install_plan: catalog unreachable")).toBe(false)
    expect(isUnknownPlanTool("connect ECONNRESET")).toBe(false)
  })
})

describe("parity with the panel (apps/src/__tests__/install-plan-parity.test.ts has the same plans)", () => {
  const cases: [string, InstallPlanView, boolean][] = [
    ["an app that adds nothing", { root: "@acme/app", installable: true, steps: [{ appId: "@acme/app" }] }, false],
    ["an app with a dependency", { root: "@acme/app", installable: true, steps: [{ appId: "@acme/base" }, { appId: "@acme/app" }], planToken: "t" }, true],
    ["a problem about a dependency", { root: "@acme/app", installable: false, steps: [], problems: [{ code: "not-found", appId: "@acme/base", message: "No catalog lists base." }] }, true],
    ["a problem about the app itself", { root: "@acme/app", installable: false, steps: [{ appId: "@acme/app" }], problems: [{ code: "cycle", appId: "@acme/app", message: "Dependency cycle: @acme/app -> @acme/app." }] }, true],
    ["a one-app plan with a warning", { root: "@acme/app", installable: true, steps: [{ appId: "@acme/app" }], planToken: "t", warnings: ["The catalog could only be read from an old copy."] }, true],
  ]
  for (const [name, plan, expected] of cases) {
    it(`${name}: needs an agreement = ${expected}`, () => {
      expect(needsAgreement(plan)).toBe(expected)
    })
  }

  it("a plan that cannot be installed is shown with its problem, and a success names the folders set aside", () => {
    const lines = describeInstallPlan(cases[3]![1])
    expect(lines).toContain("  - Dependency cycle: @acme/app -> @acme/app.")
    expect(lines.at(-1)).toBe("Nothing was installed.")
    expect(describeApplied(JSON.stringify({ installed: [{ appId: "@acme/a" }], setAside: ["/apps/a.old-1"] }))).toEqual([
      "Installed @acme/a.",
      "Folders of an earlier installation, set aside and still there: /apps/a.old-1.",
    ])
    expect(describeApplied(JSON.stringify({ installed: [], skipped: [{ appId: "@acme/a" }, { appId: "@acme/b" }] }))).toEqual(["Nothing to install: @acme/a, @acme/b already installed."])
    expect(describeApplied(JSON.stringify({ installed: [], skipped: [] }))).toEqual(["Nothing was installed."])
    expect(describeApplied("not json")).toEqual(["not json"])
  })

  it("a one-app plan with a warning shows it", () => {
    expect(describeInstallPlan(cases[4]![1])).toContain("Warning: The catalog could only be read from an old copy.")
  })
})
