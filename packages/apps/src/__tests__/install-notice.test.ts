import { describe, expect, it } from "vitest"
import { APP_INSTALL_NOTICE_EN } from "@agentproto/app"
import { describePlan } from "../store/ui/render.js"

describe("install notice", () => {
  it("shows the shared notice and source context before the plan is confirmed", () => {
    const text = describePlan({
      root: "@acme/greeter",
      installable: true,
      planToken: "tok",
      steps: [
        { appId: "@acme/dep", origin: "https://catalog.example (catalog)" },
        { appId: "@acme/greeter", origin: "https://catalog.example (catalog)" },
      ],
    } as any)
    expect(text).toContain(APP_INSTALL_NOTICE_EN)
    expect(text).toContain("Publishers are declared, not verified")
    expect(text.indexOf(APP_INSTALL_NOTICE_EN)).toBeLessThan(text.indexOf("Install 2 apps?"))
    expect(text).toContain("From https://catalog.example (catalog)")
  })
})
