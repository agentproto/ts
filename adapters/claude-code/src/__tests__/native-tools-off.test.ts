import { describe, expect, it } from "vitest"
import { nativeToolsOffProblem } from "@agentproto/harness"
import { claudeCode } from "../index.js"

describe("claude-code without built-in tools", () => {
  // Red after a version bump, on purpose. Do not just copy the new number: first check on the new version, with a model
  // that asks for them, that no built-in tool answers, in a new session and in a resumed one.
  it("is proven on the exact version this adapter runs", () => {
    const { provenOn } = claudeCode.capabilities!.nativeToolsOff!
    const pin = claudeCode.bin_args![1]!
    const at = pin.lastIndexOf("@")
    expect(provenOn[pin.slice(0, at)]).toBe(pin.slice(at + 1))
    expect(claudeCode.install).toContainEqual({ method: "npm", package: pin, global: true })
    expect(claudeCode.capabilities!.nativeToolsOff!.webSearch).toBe(true)
    expect(nativeToolsOffProblem(claudeCode)).toBeUndefined()
    expect(nativeToolsOffProblem(claudeCode, undefined, "web-search")).toBeUndefined()
  })
})
