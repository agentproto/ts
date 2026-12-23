/**
 * `sendMessage` to an id the registry does not hold throws a typed error, and
 * the sentinel platform port reads it as a dead target (not a transient
 * failure): a watch aimed at a session that is gone must park its events, not
 * hold the repository's feed cursor forever.
 */

import { afterEach, describe, expect, it } from "vitest"
import { sentinelPlatform } from "@agentproto/sentinel"

import "../../sentinel-platform.js"
import { createSessionMessage } from "../../messaging/session-message.js"
import * as sessions from "../sessions.js"
import { createSessionsRegistry } from "../sessions.js"
import { SessionNotAliveError, SessionUnknownError } from "../errors.js"
import * as runtimeRoot from "../../index.js"
import type { SessionsRegistry } from "../sessions.js"

const registries: SessionsRegistry[] = []
afterEach(() => {
  for (const r of registries.splice(0)) r.shutdown()
})

describe("sendMessage to an unknown session", () => {
  it("throws SessionUnknownError, which the sentinel port treats as not alive", async () => {
    const registry = createSessionsRegistry({ persist: false })
    registries.push(registry)
    const msg = createSessionMessage({ to: "sess_gone", from: { relation: "system" }, text: "hi", kind: "notice", urgency: "next-turn" })
    const err = await registry.sendMessage(msg, { source: "sentinel" }).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(SessionUnknownError)
    expect((err as SessionUnknownError).sessionId).toBe("sess_gone")
    expect(sentinelPlatform().messages.isSessionNotAlive(err)).toBe(true)
  })

  it("is exported from the public sessions surface, so consumers can instanceof-match it", () => {
    expect(sessions.SessionUnknownError).toBe(SessionUnknownError)
  })

  it("is exported from the package root next to SessionRetiredError", () => {
    expect(runtimeRoot.SessionUnknownError).toBe(SessionUnknownError)
  })

  it("is not a SessionNotAliveError (callers that map that class keep their behaviour)", () => {
    expect(new SessionUnknownError("s", "sendMessage")).not.toBeInstanceOf(SessionNotAliveError)
    expect(sentinelPlatform().messages.isSessionNotAlive(new Error("boom"))).toBe(false)
  })
})
