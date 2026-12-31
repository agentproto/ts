import { describe, expect, it } from "vitest"

import { noteTurnStart } from "../sessions/session-waits.js"
import type { SessionDescriptor } from "../sessions/types.js"

describe("noteTurnStart", () => {
  const start = (source?: string) => {
    const desc = { humanValidationUntil: 1 } as SessionDescriptor
    noteTurnStart(desc, false, source)
    return desc.humanValidationUntil
  }

  it("ends the validation wait on a human prompt only", () => {
    expect(start()).toBeUndefined()
    expect(start("unknown")).toBe(1)
    expect(start("agent:sess_a")).toBe(1)
  })
})
