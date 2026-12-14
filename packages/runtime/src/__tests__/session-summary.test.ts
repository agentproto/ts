/**
 * Direct tests for session-summary.ts (moved verbatim out of sessions.ts),
 * plus a check that sessions.ts still re-exports the public helpers.
 */
import { describe, it, expect } from "vitest"

import * as sessions from "../sessions/sessions.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import { isShellOnlyRow, stampHarness, toSessionSummary } from "../sessions/summary.js"

function desc(fields: Record<string, unknown>): SessionDescriptor {
  return fields as unknown as SessionDescriptor
}

describe("sessions.ts re-exports", () => {
  it("re-exports the moved helpers unchanged", () => {
    expect(sessions.isShellOnlyRow).toBe(isShellOnlyRow)
    expect(sessions.stampHarness).toBe(stampHarness)
  })
})

describe("isShellOnlyRow", () => {
  it("is true for command rows", () => {
    expect(isShellOnlyRow(desc({ kind: "command" }))).toBe(true)
  })
  it("is false for agent-cli rows", () => {
    expect(isShellOnlyRow(desc({ kind: "agent-cli", adapterSlug: "claude-code" }))).toBe(false)
  })
})

describe("stampHarness", () => {
  it("copies adapterSlug into a missing harness", () => {
    const d: { adapterSlug?: string; harness?: string } = { adapterSlug: "codex" }
    stampHarness(d)
    expect(d.harness).toBe("codex")
  })
  it("never overwrites an explicit harness", () => {
    const d: { adapterSlug?: string; harness?: string } = { adapterSlug: "codex", harness: "opencode" }
    stampHarness(d)
    expect(d.harness).toBe("opencode")
  })
  it("leaves harness unset without adapterSlug", () => {
    const d: { adapterSlug?: string; harness?: string } = {}
    stampHarness(d)
    expect(d.harness).toBeUndefined()
  })
})

describe("toSessionSummary", () => {
  it("projects the panel fields and falls back harness to adapterSlug", () => {
    const summary = toSessionSummary(
      desc({
        id: "sess_a",
        kind: "agent-cli",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        adapterSlug: "claude-code",
        cwd: "/work",
        label: "demo",
        meta: { secret: true },
      }),
    )
    expect(summary.id).toBe("sess_a")
    expect(summary.kind).toBe("agent-cli")
    expect(summary.status).toBe("running")
    expect(summary.cwd).toBe("/work")
    expect(summary.label).toBe("demo")
    expect(summary.harness).toBe("claude-code")
    expect("meta" in summary).toBe(false)
    expect("lastError" in summary).toBe(false)
    expect("provisioning" in summary).toBe(false)
  })

  it("truncates lastError to 2000 characters", () => {
    const summary = toSessionSummary(
      desc({ id: "sess_b", kind: "agent-cli", status: "error", startedAt: "x", lastError: "e".repeat(2500) }),
    )
    expect(summary.lastError).toHaveLength(2000)
  })
})
