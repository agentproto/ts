/**
 * Tool execution modes: the pure per-target resolution, the target/id checks,
 * the settings-line validation, and the config extraction.
 */

import { describe, expect, it } from "vitest"
import {
  TOOL_ACTION_METADATA_KEY,
  TOOL_EXECUTION_MODES,
  TOOL_MODES_CONFIG_KEY,
  appToolModeTarget,
  authorizeToolMode,
  declaredToolAction,
  isToolExecutionMode,
  isToolModeSetting,
  isToolModeTarget,
  resolveMode,
  resolveToolExecutionMode,
  toolModeForApprovalClass,
  toolModesFromConfig,
} from "../index.js"

describe("resolveMode", () => {
  it("a pin on the tool target answers with the user-tool source", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "approve" } }, "app:@test/app/entry")).toEqual({ mode: "approve", approver: "human", source: "user-tool" })
  })
  it("a pin on the action target answers with the user-action source", () => {
    expect(resolveMode({ "action:books:create": { mode: "approve" } }, "action:books:create")).toEqual({ mode: "approve", approver: "human", source: "user-action" })
  })
  it("the deprecated human alias resolves as approve with approver human", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "human" } }, "app:@test/app/entry")).toEqual({ mode: "approve", approver: "human", source: "user-tool" })
  })
  it("an approve line without approver defaults to human; the given approver is resolved as is", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "approve" } }, "app:@test/app/entry")).toEqual({ mode: "approve", approver: "human", source: "user-tool" })
    expect(resolveMode({ "app:@test/app/entry": { mode: "approve", approver: "agent" } }, "app:@test/app/entry")).toEqual({ mode: "approve", approver: "agent", source: "user-tool" })
  })
  it("auto and bypass carry no approver", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "auto" } }, "app:@test/app/entry")).toEqual({ mode: "auto", source: "user-tool" })
    expect(resolveMode({ "app:@test/app/entry": { mode: "bypass" } }, "app:@test/app/entry", "owner")).toEqual({ mode: "bypass", source: "user-tool" })
  })
  it("returns undefined when the target has no line", () => {
    expect(resolveMode({}, "app:@test/app/entry")).toBeUndefined()
    expect(resolveMode(undefined, "app:@test/app/entry")).toBeUndefined()
    expect(resolveMode({ "action:books:create": { mode: "bypass" } }, "app:@test/app/entry")).toBeUndefined()
  })
  it("a bypass pin binds to the owner only", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "bypass" } }, "app:@test/app/entry", "owner")).toEqual({ mode: "bypass", source: "user-tool" })
    expect(resolveMode({ "app:@test/app/entry": { mode: "bypass" } }, "app:@test/app/entry", "sess_1")).toBeUndefined()
    expect(resolveMode({ "app:@test/app/entry": { mode: "bypass" } }, "app:@test/app/entry")).toBeUndefined()
  })
  it("a non-bypass pin applies to any principal", () => {
    expect(resolveMode({ "app:@test/app/entry": { mode: "approve" } }, "app:@test/app/entry", "sess_1")).toEqual({ mode: "approve", approver: "human", source: "user-tool" })
  })
  it("a pin on the policy target answers with the user-policy source", () => {
    expect(resolveMode({ "policy:example-books-publish": { mode: "approve" } }, "policy:example-books-publish")).toEqual({ mode: "approve", approver: "human", source: "user-policy" })
    expect(resolveMode({ "policy:example-books-publish": { mode: "bypass" } }, "policy:example-books-publish", "owner")).toEqual({ mode: "bypass", source: "user-policy" })
  })
})

describe("resolveToolExecutionMode", () => {
  const input = { appId: "@test/app", toolId: "entry" }
  it("a pin on the policy target applies when neither the tool nor the action is pinned", () => {
    expect(resolveToolExecutionMode({ "policy:books-publish": { mode: "approve" } }, { ...input, policy: "books-publish" })).toEqual({ mode: "approve", approver: "human", source: "user-policy" })
  })
  it("a pin on the tool target wins over one on the policy target", () => {
    expect(
      resolveToolExecutionMode(
        { "app:@test/app/entry": { mode: "bypass" }, "policy:books-publish": { mode: "approve" } },
        { ...input, principal: "owner", policy: "books-publish" },
      ),
    ).toEqual({ mode: "bypass", source: "user-tool" })
  })
  it("a pin on the action target wins over one on the policy target", () => {
    expect(
      resolveToolExecutionMode(
        { "action:books:create": { mode: "auto" }, "policy:books-publish": { mode: "approve" } },
        { ...input, action: "books:create", policy: "books-publish" },
      ),
    ).toEqual({ mode: "auto", source: "user-action" })
  })
  it("with no line of its own, the policy pin never applies to a tool of another policy", () => {
    expect(resolveToolExecutionMode({ "policy:other": { mode: "approve" } }, { ...input, policy: "books-publish" })).toBeUndefined()
  })
  it("the tool's own declared default still applies last", () => {
    expect(resolveToolExecutionMode(undefined, { ...input, appDefault: "auto" })).toEqual({ mode: "auto", source: "app-default" })
  })
})

describe("toolModeForApprovalClass", () => {
  it("maps the declared classes; on-mutate follows its own mutates list", () => {
    expect(toolModeForApprovalClass("auto")).toBe("auto")
    expect(toolModeForApprovalClass("always")).toBe("approve")
    expect(toolModeForApprovalClass(undefined)).toBeUndefined()
  })
})

describe("declaredToolAction", () => {
  it("reads the namespaced metadata key the TOOL.md declares", () => {
    expect(declaredToolAction({ [TOOL_ACTION_METADATA_KEY]: "books:create" })).toBe("books:create")
    expect(declaredToolAction({ [TOOL_ACTION_METADATA_KEY]: "  " })).toBeUndefined()
    expect(declaredToolAction({ [TOOL_ACTION_METADATA_KEY]: 7 })).toBeUndefined()
    expect(declaredToolAction(undefined)).toBeUndefined()
  })
})

describe("isToolModeTarget", () => {
  it("accepts the declared target shapes", () => {
    expect(isToolModeTarget(appToolModeTarget("@test/app", "entry"))).toBe(true)
    expect(isToolModeTarget("app:@scope/nested/entry")).toBe(true)
    expect(isToolModeTarget("action:books:create")).toBe(true)
    expect(isToolModeTarget("policy:books-publish")).toBe(true)
  })
  it("refuses anything else", () => {
    expect(isToolModeTarget("app:entry")).toBe(false)
    expect(isToolModeTarget("app:/entry")).toBe(false)
    expect(isToolModeTarget("entry")).toBe(false)
    expect(isToolModeTarget("books:create")).toBe(false)
    expect(isToolModeTarget("native:entry")).toBe(false)
    expect(isToolModeTarget("app:entry extra")).toBe(false)
    expect(isToolModeTarget("")).toBe(false)
  })
})

describe("isToolExecutionMode", () => {
  it("accepts only the three writable modes", () => {
    for (const mode of TOOL_EXECUTION_MODES) expect(isToolExecutionMode(mode)).toBe(true)
    // The deprecated alias is a read spelling, never a writable mode value.
    expect(isToolExecutionMode("human")).toBe(false)
    expect(isToolExecutionMode("ask")).toBe(false)
    expect(isToolExecutionMode(undefined)).toBe(false)
  })
})

describe("isToolModeSetting", () => {
  it("a bare mode line is well-formed", () => {
    expect(isToolModeSetting({ mode: "human" })).toBe(true)
    expect(isToolModeSetting({ mode: "approve" })).toBe(true)
    expect(isToolModeSetting({ mode: "bypass" })).toBe(true)
  })
  it("the deprecated human alias is accepted as a read spelling", () => {
    expect(isToolModeSetting({ mode: "human", urgency: "high" })).toBe(true)
  })
  it("approver rides on approve only: refused on auto and bypass, rejected values refused", () => {
    expect(isToolModeSetting({ mode: "approve", approver: "agent" })).toBe(true)
    expect(isToolModeSetting({ mode: "approve", approver: "any" })).toBe(true)
    expect(isToolModeSetting({ mode: "approve", approver: "human" })).toBe(true)
    expect(isToolModeSetting({ mode: "auto", approver: "agent" })).toBe(false)
    expect(isToolModeSetting({ mode: "bypass", approver: "agent" })).toBe(false)
    expect(isToolModeSetting({ mode: "human", approver: "agent" })).toBe(false)
    expect(isToolModeSetting({ mode: "approve", approver: "everyone" })).toBe(false)
  })
  it("the delivery hints validate without being read", () => {
    expect(isToolModeSetting({ mode: "auto", channels: ["telegram"], urgency: "high", ttlMs: 60_000, onUndelivered: "hold" })).toBe(true)
    expect(isToolModeSetting({ mode: "auto", channels: [""] })).toBe(false)
    expect(isToolModeSetting({ mode: "auto", urgency: "now" })).toBe(false)
    expect(isToolModeSetting({ mode: "auto", ttlMs: 0 })).toBe(false)
    expect(isToolModeSetting({ mode: "auto", ttlMs: 1.5 })).toBe(false)
    expect(isToolModeSetting({ mode: "auto", onUndelivered: "bounce" })).toBe(false)
  })
  it("refuses a line with no mode or a non-object line", () => {
    expect(isToolModeSetting({})).toBe(false)
    expect(isToolModeSetting("human")).toBe(false)
    expect(isToolModeSetting({ mode: "ask" })).toBe(false)
    expect(isToolModeSetting(null)).toBe(false)
  })
})

describe("toolModesFromConfig", () => {
  it("reads the config's tools.modes record, dropping malformed lines", () => {
    expect(
      toolModesFromConfig({ tools: { modes: { "app:@test/app/entry": { mode: "approve", approver: "agent" }, "action:books:create": { mode: "bypass", urgency: "high" }, "app:@test/app/bad": { mode: "ask" }, "app:@test/app/other": 7 } } }),
    ).toEqual({ "app:@test/app/entry": { mode: "approve", approver: "agent" }, "action:books:create": { mode: "bypass", urgency: "high" } })
  })
  it("a stored human mode reads as its approve alias with approver human", () => {
    expect(
      toolModesFromConfig({ tools: { modes: { "app:@test/app/entry": { mode: "human" } } } }),
    ).toEqual({ "app:@test/app/entry": { mode: "approve", approver: "human" } })
  })
  it("a line refusing approver validation is dropped", () => {
    expect(
      toolModesFromConfig({ tools: { modes: { "app:@test/app/entry": { mode: "auto", approver: "agent" } } } }),
    ).toEqual({})
  })
  it("returns undefined for a missing or malformed record", () => {
    expect(toolModesFromConfig({})).toBeUndefined()
    expect(toolModesFromConfig({ tools: {} })).toBeUndefined()
    expect(toolModesFromConfig({ tools: { modes: [] } })).toBeUndefined()
  })
})

describe("authorizeToolMode journal", () => {
  const resolveAs = (mode: "auto" | "approve" | "bypass", source: "app-default" | "user-tool") => () => ({ mode, source })

  it("logs a tool's auto default once per process, not on every call", async () => {
    const lines: string[] = []
    const opts = { mode: resolveAs("auto", "app-default"), log: (l: string) => lines.push(l) }
    for (let i = 0; i < 5; i++) await authorizeToolMode(opts, { appId: "@test/journal", toolId: "poll.status" })
    await authorizeToolMode(opts, { appId: "@test/journal", toolId: "poll.jobs" })
    expect(lines).toEqual([
      "[tool-mode] mode=auto source=app-default tool=app:@test/journal/poll.status",
      "[tool-mode] mode=auto source=app-default tool=app:@test/journal/poll.jobs",
    ])
  })

  it("logs a user pin and a non-auto default on every call", async () => {
    const lines: string[] = []
    const log = (l: string) => lines.push(l)
    for (let i = 0; i < 2; i++) {
      await authorizeToolMode({ mode: resolveAs("auto", "user-tool"), log }, { appId: "@test/journal", toolId: "pinned" })
      await authorizeToolMode({ mode: resolveAs("approve", "app-default"), log }, { appId: "@test/journal", toolId: "gated" })
    }
    expect(lines).toEqual([
      "[tool-mode] mode=auto source=user-tool tool=app:@test/journal/pinned",
      "[tool-mode] mode=approve source=app-default tool=app:@test/journal/gated",
      "[tool-mode] mode=auto source=user-tool tool=app:@test/journal/pinned",
      "[tool-mode] mode=approve source=app-default tool=app:@test/journal/gated",
    ])
  })
})
