/**
 * Direct tests for session-resume.ts (resume eligibility and restart policy
 * helpers moved verbatim out of sessions.ts), plus a check that sessions.ts
 * still re-exports them.
 */
import { describe, it, expect } from "vitest"

import * as sessions from "../sessions/sessions.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import {
  INTERRUPTED_PENDING_BOOT,
  MAX_RESUME_ATTEMPTS,
  ResumeDisabledError,
  SANDBOX_GONE_DEFAULT_RESTART_POLICY,
  canResume,
  crashReasonText,
  isProviderBoxSession,
  isResumable,
} from "../lifecycle/resume.js"

function desc(fields: Record<string, unknown>): SessionDescriptor {
  return fields as unknown as SessionDescriptor
}

const resumable = {
  kind: "agent-cli",
  adapterSlug: "claude-code",
  adapterSessionId: "abc",
  cwd: "/work",
}

describe("sessions.ts re-exports", () => {
  it("re-exports the moved public names unchanged", () => {
    expect(sessions.isResumable).toBe(isResumable)
    expect(sessions.canResume).toBe(canResume)
    expect(sessions.isProviderBoxSession).toBe(isProviderBoxSession)
    expect(sessions.ResumeDisabledError).toBe(ResumeDisabledError)
    expect(sessions.MAX_RESUME_ATTEMPTS).toBe(MAX_RESUME_ATTEMPTS)
    expect(sessions.INTERRUPTED_PENDING_BOOT).toBe(INTERRUPTED_PENDING_BOOT)
    expect(sessions.SANDBOX_GONE_DEFAULT_RESTART_POLICY).toBe(SANDBOX_GONE_DEFAULT_RESTART_POLICY)
  })
})

describe("isResumable", () => {
  it("accepts an agent-cli row carrying slug, adapter session id and cwd", () => {
    expect(isResumable(desc(resumable))).toBe(true)
  })
  it("rejects other kinds, missing essentials, archived and host-detached rows", () => {
    expect(isResumable(desc({ ...resumable, kind: "command" }))).toBe(false)
    expect(isResumable(desc({ ...resumable, adapterSlug: undefined }))).toBe(false)
    expect(isResumable(desc({ ...resumable, adapterSessionId: undefined }))).toBe(false)
    expect(isResumable(desc({ ...resumable, cwd: "" }))).toBe(false)
    expect(isResumable(desc({ ...resumable, archived: true }))).toBe(false)
    expect(isResumable(desc({ ...resumable, hostDetached: true }))).toBe(false)
  })
})

describe("canResume", () => {
  it("applies the attempt cap on top of isResumable", () => {
    expect(MAX_RESUME_ATTEMPTS).toBe(3)
    expect(canResume(desc(resumable))).toBe(true)
    expect(canResume(desc({ ...resumable, resumeAttempts: 2 }))).toBe(true)
    expect(canResume(desc({ ...resumable, resumeAttempts: 3 }))).toBe(false)
    expect(canResume(desc({ ...resumable, kind: "command" }))).toBe(false)
  })
})

describe("isProviderBoxSession", () => {
  it("is true for a remote row with a sandbox id not on a device provider", () => {
    expect(isProviderBoxSession(desc({ remote: true, sandboxId: "sb_1", sandboxProvider: "e2b" }))).toBe(true)
    expect(isProviderBoxSession(desc({ remote: true, sandboxId: "sb_1" }))).toBe(true)
  })
  it("is false for device spawns, local rows or a missing sandbox id", () => {
    expect(isProviderBoxSession(desc({ remote: true, sandboxId: "sb_1", sandboxProvider: "device:mac" }))).toBe(false)
    expect(isProviderBoxSession(desc({ remote: false, sandboxId: "sb_1" }))).toBe(false)
    expect(isProviderBoxSession(desc({ remote: true, sandboxId: "" }))).toBe(false)
  })
})

describe("crashReasonText", () => {
  it("words each crash reason", () => {
    expect(crashReasonText("process-gone", 42)).toBe("adapter process gone (pid 42) — session crashed")
    expect(crashReasonText("transport-closed", 42)).toBe(
      "adapter connection closed (pid 42 may still be running) — session crashed",
    )
    expect(crashReasonText("transport-closed", null)).toBe(
      "adapter connection closed (pid ? may still be running) — session crashed",
    )
  })
})

describe("ResumeDisabledError", () => {
  it("carries the id, attempt count and message", () => {
    const err = new ResumeDisabledError("sess_x", 3)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe("ResumeDisabledError")
    expect(err.sessionId).toBe("sess_x")
    expect(err.attempts).toBe(3)
    expect(err.message).toBe("resume disabled after 3 failed attempts — use session_restart")
  })
})

describe("constants", () => {
  it("keeps the literal values", () => {
    expect(INTERRUPTED_PENDING_BOOT).toBe("pending-next-boot")
    expect(SANDBOX_GONE_DEFAULT_RESTART_POLICY).toEqual({
      on: ["sandbox-gone"],
      maxRetries: 3,
      windowMs: 600_000,
      baseDelayMs: 5_000,
      factor: 2,
      maxDelayMs: 60_000,
    })
  })
})
