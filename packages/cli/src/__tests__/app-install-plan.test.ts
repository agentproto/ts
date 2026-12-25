import { describe, expect, it } from "vitest"
import { describeApplyFailure, describeInstallPlan, needsAgreement, parseInstallPlan, type InstallPlanView } from "../app-install-plan.js"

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
      codeKept: ["/apps/provider"],
      stateKept: ["/state/base"],
    })
    expect(describeApplyFailure(text)).toEqual([
      'step 3 of 3 ("@acme/app") failed: boom. Removed again: @acme/provider, @acme/base. Nothing was installed.',
      "Data folders left where they are, nothing of yours was deleted: /data/base.",
      "App folders that were already there and were left in place: /apps/provider.",
      "State folders left where they are: /state/base.",
    ])
    expect(describeApplyFailure("plain text")).toEqual(["plain text"])
  })
})
