import { describe, expect, it } from "vitest"

import { readOwnerOpeningSetting } from "../settings.js"

describe("apps.ownerOpening", () => {
  it("is off when absent, when not enabled, and with `enabled` anything but true", () => {
    expect(readOwnerOpeningSetting(undefined)).toEqual({ state: "off" })
    expect(readOwnerOpeningSetting({})).toEqual({ state: "off" })
    expect(readOwnerOpeningSetting({ ownerOpening: {} })).toEqual({ state: "off" })
    expect(readOwnerOpeningSetting({ ownerOpening: { enabled: false, telegramIds: ["1"], telegramBotIds: ["2"] } })).toEqual({ state: "off" })
  })

  it("reads the lists when enabled, without duplicates", () => {
    expect(readOwnerOpeningSetting({ ownerOpening: { enabled: true, telegramIds: ["1", "1", "2"], telegramBotIds: ["9"], closedApps: ["@acme/x"] } })).toEqual({
      state: "on",
      telegramIds: ["1", "2"],
      telegramBotIds: ["9"],
      closedApps: ["@acme/x"],
    })
  })

  it("closes on a value that is wrong: never read as a wider setting", () => {
    const bad: unknown[] = [
      "yes",
      [],
      { enabled: "true" },
      { enabled: true, telegramIds: "1" },
      { enabled: true, telegramIds: [1] },
      { enabled: true, telegramIds: ["1a"] },
      { enabled: true, telegramBotIds: ["-5"] },
      { enabled: true, closedApps: ["Not An App"] },
      { enabled: true, telegramIds: Array.from({ length: 300 }, (_, i) => String(i + 1)) },
      { enabled: true, humanTelegramIds: ["1"] },
    ]
    for (const ownerOpening of bad) expect(readOwnerOpeningSetting({ ownerOpening }), JSON.stringify(ownerOpening)).toMatchObject({ state: "invalid" })
    expect(readOwnerOpeningSetting("nope")).toMatchObject({ state: "invalid" })
  })

  it("does not read approvals.humanTelegramIds: the two lists are apart", () => {
    expect(readOwnerOpeningSetting({ humanTelegramIds: ["1"] })).toEqual({ state: "off" })
  })
})

describe("apps.ownerOpening.importedOpen", () => {
  const read = (importedOpen: unknown, enabled = true) => readOwnerOpeningSetting({ ownerOpening: { enabled, telegramIds: ["1"], telegramBotIds: ["2"], importedOpen } })
  const invalid = (v: unknown) => expect(read(v)).toMatchObject({ state: "invalid", reason: expect.stringContaining("importedOpen") })

  it("is absent by default: no agreement", () => {
    expect(readOwnerOpeningSetting({ ownerOpening: { enabled: true, telegramIds: ["1"], telegramBotIds: ["2"] } })).not.toHaveProperty("importedOpen")
  })

  it("reads an alias and exact tool names by app id", () => {
    const s = read({ "@acme/viewer": { alias: "media", tools: ["list", "read", "list"] } })
    expect(s).toMatchObject({ state: "on" })
    expect((s as unknown as { importedOpen: Map<string, unknown> }).importedOpen.get("@acme/viewer")).toEqual({ alias: "media", tools: ["list", "read"] })
  })

  it.each<[string, unknown]>([
    ["not an object", ["a"]],
    ["a key that is not an app id", { "No Good": { alias: "a", tools: ["t"] } }],
    ["a wildcard tool", { "@acme/viewer": { alias: "a", tools: ["*"] } }],
    ["a prefix pattern", { "@acme/viewer": { alias: "a", tools: ["list_*"] } }],
    ["a tool with a slash", { "@acme/viewer": { alias: "a", tools: ["a/b"] } }],
    ["a full imported id", { "@acme/viewer": { alias: "a", tools: ["imported:a/b"] } }],
    ["no tools", { "@acme/viewer": { alias: "a", tools: [] } }],
    ["tools not a list", { "@acme/viewer": { alias: "a", tools: "list" } }],
    ["an alias with a slash", { "@acme/viewer": { alias: "a/b", tools: ["t"] } }],
    ["no alias", { "@acme/viewer": { tools: ["t"] } }],
    ["an unknown field", { "@acme/viewer": { alias: "a", tools: ["t"], allowAll: true } }],
    ["a list entry", { "@acme/viewer": ["t"] }],
  ])("refuses %s, naming the setting", (_l, value) => {
    invalid(value)
  })

  it("is refused even when the opening is switched off, so a typo is seen at once", () => {
    expect(read({ "@acme/viewer": { alias: "a", tools: ["*"] } }, false)).toMatchObject({ state: "invalid" })
  })
})

describe("apps.ownerOpening.buttonEpoch", () => {
  const read = (buttonEpoch: unknown) => readOwnerOpeningSetting({ ownerOpening: { enabled: true, telegramIds: ["1"], telegramBotIds: ["2"], buttonEpoch } })

  it("takes a whole number of 0 or more, 0 being the default", () => {
    for (const epoch of [undefined, 0]) {
      expect(read(epoch)).toMatchObject({ state: "on" })
      expect(read(epoch)).not.toHaveProperty("buttonEpoch")
    }
    expect(read(3)).toMatchObject({ state: "on", buttonEpoch: 3 })
  })

  it("closes the opening on anything else", () => {
    for (const bad of [-1, 1.5, "1", true, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2, {}]) {
      expect(read(bad), String(bad)).toMatchObject({ state: "invalid" })
    }
  })
})
