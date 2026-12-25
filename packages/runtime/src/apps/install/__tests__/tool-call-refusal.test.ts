import { describe, expect, it } from "vitest"
import { appToolCallRefusal } from "../../tool-call-refusal.js"

describe("appToolCallRefusal", () => {
  it("never lets app_provision through an app's page", () => {
    expect(appToolCallRefusal("app_provision")).toBe(`app_tool_call: "app_provision" runs on the host's own initiative; use app_install.`)
  })

  it("lets an ordinary tool through", () => {
    expect(appToolCallRefusal("app_list")).toBeUndefined()
  })
})
