/**
 * Wiring guard for the Antigravity eager surface: the pure selection helper,
 * and the self-mount builder that carries `?profile=antigravity` + `deferred=0`
 * on the daemon gateway URL.
 */

import { describe, expect, it } from "vitest"
import {
  ANTIGRAVITY_PROFILE,
  antigravitySurfaceProfile,
} from "../antigravity-surface.js"
import { buildDaemonSelfMountEntry } from "../spawn/session-spawn.js"

describe("antigravitySurfaceProfile", () => {
  it("selects the antigravity profile only for a local antigravity spawn", () => {
    expect(antigravitySurfaceProfile("antigravity", undefined)).toBe(ANTIGRAVITY_PROFILE)
    expect(antigravitySurfaceProfile("antigravity", { provider: "e2b" })).toBeUndefined()
    expect(antigravitySurfaceProfile("claude-code", undefined)).toBeUndefined()
    expect(antigravitySurfaceProfile("opencode", undefined)).toBeUndefined()
  })
})

describe("buildDaemonSelfMountEntry", () => {
  it("appends profile=antigravity and deferred=0 when asked", () => {
    const entry = buildDaemonSelfMountEntry("http://127.0.0.1:9999/mcp", {
      delegationDenied: false,
      deferredToolsOverride: false,
      callerSessionId: "sess_test",
      toolProfile: "antigravity",
    })
    const params = new URL(entry.ref!).searchParams
    expect(params.get("profile")).toBe("antigravity")
    expect(params.get("deferred")).toBe("0")
    expect(params.get("callerSessionId")).toBe("sess_test")
  })

  it("leaves the URL unchanged when no profile is requested", () => {
    const entry = buildDaemonSelfMountEntry("http://127.0.0.1:9999/mcp", {
      delegationDenied: false,
      callerSessionId: "sess_test",
    })
    expect(new URL(entry.ref!).searchParams.has("profile")).toBe(false)
  })
})
