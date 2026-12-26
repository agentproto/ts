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
