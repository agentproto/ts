import { describe, expect, it } from "vitest"
import { writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { CONFIG_FILE_PATH } from "../../config/save-config.js"
import { readLinkPolicy, readLinkPolicySync } from "../read-settings.js"
import { linkPolicyOf, linkPolicyOfText, telegramPolicyRefusal } from "../settings.js"

describe("app link settings", () => {
  const appId = "@example/app"

  it("uses the last parsed policy across both readers only for damaged config", async () => {
    const path = CONFIG_FILE_PATH()
    const otherPath = join(path, "..", "other.json")
    const enabled = '{"apps":{"linkPolicy":{"enabled":true}}}'
    const damaged = '{"daemon":'
    await writeFile(path, enabled)
    expect(await readLinkPolicy(path)).toMatchObject({ state: "on" })
    await writeFile(path, damaged)
    expect(readLinkPolicySync(path)).toEqual({ state: "invalid" })

    await writeFile(otherPath, damaged)
    expect(await readLinkPolicy(otherPath)).toEqual({ state: "off" })
    await rm(path)
    expect(await readLinkPolicy(path)).toEqual({ state: "invalid" })
    await writeFile(path, "null")
    expect(readLinkPolicySync(path)).toEqual({ state: "invalid" })
    await rm(otherPath)
    expect(readLinkPolicySync(otherPath)).toEqual({ state: "off" })
    await writeFile(path, enabled)
    expect(readLinkPolicySync(path)).toMatchObject({ state: "on" })
    await writeFile(path, damaged)
    expect(await readLinkPolicy(path)).toEqual({ state: "invalid" })
    await writeFile(path, "{}")
    expect(readLinkPolicySync(path)).toEqual({ state: "off" })
    await writeFile(path, damaged)
    expect(await readLinkPolicy(path)).toEqual({ state: "off" })
  })

  it.each([
    ["{}", "off"],
    ['{"x":1,"x":2}', "off"],
    ['\uFEFF{}', "off"],
    ["not JSON", "off"],
    ['{"apps":null}', "off"],
    ['{"apps":[]}', "off"],
    ['{"apps":{"linkPolicy":{} }}', "off"],
    ['{"apps":{"linkPolicy":{"enabled":false}}}', "off"],
    ['{"apps":{"linkPolicy":{"enabled":true}}}', "on"],
    ['{"x":1,"x":2,"apps":{"linkPolicy":{"enabled":true}}}', "invalid"],
    ['\uFEFF{"apps":{"linkPolicy":{}}}', "invalid"],
    ['{"apps":{"linkPolicy":', "invalid"],
    ['{"apps":null,"note":"linkPolicy"}', "off"],
    ['{"apps":[],"note":"linkPolicy"}', "off"],
    ['{"apps":{"readGrants":{"linkPolicy":[]}},"daemon":{"label":"linkPolicy"}}', "off"],
    ['{"linkPolicy":null}', "invalid"],
    ['{"apps":{"linkPolicy":{"enabled":true}},"apps":{}}', "invalid"],
    ['{"apps":{"linkPolicy":{"enabled":false,"overrides":[]}}}', "invalid"],
    ['{"apps":{"linkPolicy":null}}', "invalid"],
    ['{"apps":{"link\\u0050olicy":{"enabled":true}}}', "on"],
    ['{"apps":{"link\\u0050olicy":{"enabled":true}},"apps":{}}', "invalid"],
  ])("classifies the policy in %j as %s", (raw, state) => {
    expect(linkPolicyOfText(raw).state).toBe(state)
  })

  it("preserves the default and explicit off verdict byte for byte", () => {
    for (const apps of [undefined, {}, { linkPolicy: { enabled: false } }]) {
      const policy = linkPolicyOf(apps)
      expect(JSON.stringify(policy)).toBe('{"state":"off"}')
      expect(telegramPolicyRefusal(policy, appId, undefined)).toBeUndefined()
    }
  })

  it("refuses an invalid switch and invalid override table", () => {
    for (const linkPolicy of [null, { enable: true }, { enabled: "true" }, { enabled: true, overrides: [] }]) {
      expect(telegramPolicyRefusal(linkPolicyOf({ linkPolicy }), appId, "telegram-allowed"))
        .toBe("Fix the host app link policy settings.")
    }
  })

  it("requires an explicit manifest opt-in", () => {
    const policy = linkPolicyOf({ linkPolicy: { enabled: true } })
    for (const route of [undefined, "unknown", "end-to-end-only"]) {
      expect(telegramPolicyRefusal(policy, appId, route)).toBe("Open it in the paired browser.")
    }
    expect(telegramPolicyRefusal(policy, appId, "telegram-allowed")).toBeUndefined()
  })

  it("allows an override to restrict its app only", () => {
    const policy = linkPolicyOf({ linkPolicy: { enabled: true, overrides: { [appId]: "end-to-end-only" } } })
    expect(telegramPolicyRefusal(policy, appId, "telegram-allowed")).toBe("Open it in the paired browser.")
    expect(telegramPolicyRefusal(policy, "@example/other", "telegram-allowed")).toBeUndefined()
  })

  it("refuses an override that attempts to loosen the manifest", () => {
    const policy = linkPolicyOf({ linkPolicy: { enabled: true, overrides: { [appId]: "telegram-allowed" } } })
    expect(telegramPolicyRefusal(policy, appId, "end-to-end-only"))
      .toBe("Fix the host app link policy settings.")
  })
})
