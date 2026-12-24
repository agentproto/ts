import { describe, expect, it } from "vitest"

import { isColdWakeGuardableSource } from "../cold-wake.js"

describe("isColdWakeGuardableSource", () => {
  it("guards prompts from outside the daemon", () => {
    for (const source of [undefined, "user", "http:chat", "telegram"]) {
      expect(isColdWakeGuardableSource(source)).toBe(true)
    }
  })

  it("never guards automated or runtime prompts", () => {
    for (const source of [
      "agent:sess_a",
      "child:sess_b",
      "policy:supervisor-nudge",
      "policy:supervisor-judge",
      "workflow:agent-step",
      "cron",
      "daemon:task-idle",
      "tool-job:tj_1",
      "sentinel",
      "runtime:auto-compact",
    ]) {
      expect(isColdWakeGuardableSource(source)).toBe(false)
    }
  })
})
