/**
 * `tools.inheritDeny` is not a detach setting: it has its own key list, it is listed beside the other keys (so `config_get` and
 * `config_set` see it), and only the operator may write it.
 */

import { describe, expect, it } from "vitest"

import { CONFIG_KEYS } from "../config-schema.js"
import { INHERIT_DENY_CONFIG_KEYS } from "../inherit-deny-config.js"
import { TOOLS_DETACH_CONFIG_KEYS } from "../tools-detach-schema.js"
import { isOperatorOnlyConfigKey } from "../config-tools.js"

describe("tools.inheritDeny", () => {
  it("has its own key list, apart from the detach keys", () => {
    expect(INHERIT_DENY_CONFIG_KEYS.map(k => k.path)).toEqual(["tools.inheritDeny"])
    expect(TOOLS_DETACH_CONFIG_KEYS.map(k => k.path)).not.toContain("tools.inheritDeny")
  })
  it("is declared once among the keys config_get and config_set know, and takes report or on only", () => {
    expect(CONFIG_KEYS.filter(k => k.path === "tools.inheritDeny")).toHaveLength(1)
    const key = INHERIT_DENY_CONFIG_KEYS[0]!
    expect(key.schema.safeParse("on").success).toBe(true)
    expect(key.schema.safeParse("report").success).toBe(true)
    expect(key.schema.safeParse("sometimes").success).toBe(false)
    expect(key.default).toBe("report")
  })
  it("stays reserved to the operator, with its section too", () => {
    expect(isOperatorOnlyConfigKey("tools.inheritDeny")).toBe(true)
    expect(isOperatorOnlyConfigKey("tools")).toBe(true)
    expect(isOperatorOnlyConfigKey("tools.detachDefault")).toBe(false)
  })
})
