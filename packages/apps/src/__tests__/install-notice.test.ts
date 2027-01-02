import { describe, expect, it } from "vitest"
import { APP_INSTALL_NOTICE_EN } from "@agentproto/app"
import { describePlan, describePreview } from "../store/ui/render.js"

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

  it("names the known catalog publisher even when the daemon's label says unknown", () => {
    const url = "https://x.test/greeter.agentapp"
    const text = describePreview(
      {
        needsConfirmation: true,
        confirm: "tok",
        kind: "agentapp",
        url,
        sourceLabel: `Publisher: unknown (declared, not verified). Source: ${url} (package).`,
      },
      "acme",
    )
    expect(text).toContain(`Publisher: acme (declared, not verified). Source: ${url} (package).`)
    expect(text).not.toContain("Publisher: unknown")
  })

  it("keeps the daemon's source label when no publisher is known", () => {
    const sourceLabel = "Publisher: unknown (declared, not verified). Source: https://x.test/repo.git (git address)."
    const text = describePreview({ needsConfirmation: true, confirm: "tok", kind: "git", url: "https://x.test/repo.git", sourceLabel })
    expect(text).toContain(sourceLabel)
  })
})
