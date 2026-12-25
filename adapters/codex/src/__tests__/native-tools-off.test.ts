import { describe, expect, it } from "vitest"
import { nativeToolsOffProblem } from "@agentproto/harness"
import { codex } from "../index.js"

describe("codex without built-in tools", () => {
  // Red after a version bump, on purpose. Do not just copy the new number: first check on the new version, with a model
  // that asks for them, that no built-in tool answers, in a new session and in a resumed one.
  it("is proven on the exact version this adapter runs", () => {
    const { provenOn } = codex.capabilities!.nativeToolsOff!
    const pin = codex.bin_args![1]!
    const at = pin.lastIndexOf("@")
    expect(provenOn[pin.slice(0, at)]).toBe(pin.slice(at + 1))
    expect(codex.install).toContainEqual({ method: "npm", package: pin, global: true })
    expect(nativeToolsOffProblem(codex, "linux")).toBeUndefined()
    expect(nativeToolsOffProblem(codex, "win32")).toContain("on Windows")
  })

  it("names the Codex version too, which the wrapper leaves open", () => {
    expect(codex.capabilities!.nativeToolsOff!.provenOn["@openai/codex"]).toMatch(/^\d+\.\d+\.\d+$/)
  })
})
