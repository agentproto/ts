import { describe, expect, it } from "vitest"
import { licenseAddAdvice } from "../copyable-command.js"

const APP = "@acme/reports"

describe("a command to copy", () => {
  it("carries a plain address between double quotes", () => {
    const advice = licenseAddAdvice(APP, "https://apps.acme.example:8443/v1/catalog.json?lang=en")
    expect(advice).toMatch(/: agentproto app license add "@acme\/reports" --catalog "https:\/\/apps\.acme\.example:8443\/v1\/catalog\.json\?lang=en"$/)
  })

  it.each([
    "https://e.test/$(id);x",
    "https://e.test/it's",
    "https://e.test/a&b",
    "https://e.test/a|b",
    "https://e.test/`id`",
    "https://e.test/?a=1&b=2",
    "https://e.test/!!",
    "https://e.test/#x",
    "https://e.test/%USERNAME%",
    "https://e.test/a*",
  ])("never carries %s, nor repeats it", raw => {
    const url = new URL(raw).href
    const advice = licenseAddAdvice(APP, url)
    expect(advice).not.toContain("e.test")
    expect(advice).toMatch(/catalog\.sources/)
    expect(advice).toMatch(/: agentproto app license add "@acme\/reports"$/)
  })

  it.each(["@acme/$(id)", "@acme/a b", "@acme/x;id", "acme", "@acme/x\"", "@acme/x\nid", "@-a/x"])("refuses the app id %j", id => {
    expect(() => licenseAddAdvice(id, "https://e.test/c.json")).toThrow(/@scope\/name/)
  })
})
