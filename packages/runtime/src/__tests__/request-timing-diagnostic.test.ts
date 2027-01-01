import { describe, expect, it } from "vitest"
import { emitForwardedRequestDiagnostic, safeDiagnosticRoute } from "../http/request-timing.js"

describe("emitForwardedRequestDiagnostic", () => {
  it("does not emit a raw path segment that authenticates", () => {
    const events: Array<{ type: string; line: string }> = []
    emitForwardedRequestDiagnostic(
      {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.9", host: "example.test" },
      },
      "/mcp/events/super-secret-token-123?token=abc&scope=admin",
      { emit: (e) => events.push(e as { type: string; line: string }) },
    )

    expect(events).toHaveLength(1)
    const line = events[0]!.line
    expect(line).toContain("[http-in] POST")
    expect(line).toContain("/mcp/events/:id")
    expect(line).not.toContain("super-secret-token-123")
    expect(line).not.toContain("token=abc")
    expect(line).not.toContain("scope=admin")
    expect(line).not.toContain("?")
  })

  it("uses a fixed safe label for unknown routes", () => {
    const events: Array<{ type: string; line: string }> = []
    emitForwardedRequestDiagnostic(
      {
        method: "GET",
        headers: { "x-forwarded-for": "203.0.113.9" },
      },
      "/secret-hook/very-private-token",
      { emit: (e) => events.push(e as { type: string; line: string }) },
    )

    expect(events).toHaveLength(1)
    const line = events[0]!.line
    expect(line).toContain("/<unknown>")
    expect(line).not.toContain("secret-hook")
    expect(line).not.toContain("very-private-token")
  })

  it("does nothing when the request is not forwarded", () => {
    const events: unknown[] = []
    emitForwardedRequestDiagnostic(
      { method: "GET", headers: {} },
      "/mcp/events/secret",
      { emit: (e) => events.push(e) },
    )
    expect(events).toHaveLength(0)
  })
})

describe("safeDiagnosticRoute", () => {
  it("normalizes known routes and masks dynamic segments", () => {
    expect(safeDiagnosticRoute("/mcp/events/secret-value")).toBe("/mcp/events/:id")
    expect(safeDiagnosticRoute("/mcp/caller/sess_123")).toBe("/mcp/caller/:id")
    expect(safeDiagnosticRoute("/mcp/imported/import-1")).toBe("/mcp/imported/:id")
  })

  it("drops query and fragment", () => {
    expect(safeDiagnosticRoute("/health?token=abc")).toBe("/health")
  })
})
