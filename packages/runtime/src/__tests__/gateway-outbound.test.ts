/**
 * A gateway that keeps nothing sends nothing outside itself: what it sent would
 * outlive the process that sent it, while the request behind it does not.
 */

import { describe, expect, it } from "vitest"

import { maySendOutside } from "../approvals/gateway-outbound.js"

describe("may a gateway send outside itself", () => {
  it("yes, when its state is on disk", () => {
    expect(maySendOutside(undefined)).toBe(true)
  })

  it("no, when its state dies with it", () => {
    expect(maySendOutside("/var/folders/x/T/agentproto-approvals-abc123")).toBe(false)
  })
})
