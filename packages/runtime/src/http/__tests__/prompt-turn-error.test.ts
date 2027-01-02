import { describe, expect, it } from "vitest"
import type { SessionDescriptor } from "../../sessions/descriptor.js"
import { sendAndReadTurnError } from "../prompt-turn-error.js"

const read = (before: Partial<SessionDescriptor> | undefined, after: Partial<SessionDescriptor> | undefined) => {
  let current = before
  return sendAndReadTurnError({ get: () => current as SessionDescriptor | undefined }, "sess_1", async () => { current = after })
}
const old = { lastTurnErroredAt: "2027-01-01T00:00:00.000Z", lastTurnErrorMessage: "old" }

describe("sendAndReadTurnError", () => {
  it("reports the error of the turn that just ran, with its detail when there is one", async () => {
    const now = { lastTurnErroredAt: "2027-01-01T00:01:00.000Z", lastTurnErrorMessage: "quota exceeded" }
    expect(await read({}, now)).toEqual({ turnError: { message: "quota exceeded" } })
    const lastTurnErrorDetail = { kind: "x" } as unknown as NonNullable<SessionDescriptor["lastTurnErrorDetail"]>
    expect(await read(old, { ...now, lastTurnErrorDetail })).toEqual({ turnError: { message: "quota exceeded", detail: lastTurnErrorDetail } })
  })

  it("reports nothing for a clean turn, an earlier error or a session that is gone", async () => {
    expect(await read({}, {})).toEqual({})
    expect(await read(old, old)).toEqual({})
    expect(await read(old, undefined)).toEqual({})
  })

  it("lets a refused prompt throw", async () => {
    await expect(sendAndReadTurnError({ get: () => undefined }, "sess_1", async () => { throw new Error("no session") })).rejects.toThrow("no session")
  })
})
