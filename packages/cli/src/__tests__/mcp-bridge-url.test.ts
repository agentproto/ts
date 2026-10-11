import { describe, expect, it } from "vitest"

import {
  CALLER_SESSION_ID_RE,
  DEFAULT_MCP_HOST_LABEL,
  readCallerSessionId,
  resolveUpstreamUrl,
} from "../commands/mcp-bridge.logic.js"

describe("resolveUpstreamUrl", () => {
  it("returns the URL unchanged when no session id is handed over", () => {
    const url = "http://127.0.0.1:18790/mcp"
    expect(resolveUpstreamUrl(url, undefined, undefined)).toBe(url)
    expect(resolveUpstreamUrl(url, "", "claude-code")).toBe(url)
  })

  it("appends callerSessionId + host when the env var is set", () => {
    const out = resolveUpstreamUrl("http://127.0.0.1:18790/mcp", "6ea7d115-abcd", undefined)
    expect(readCallerSessionId(out)).toBe("6ea7d115-abcd")
    expect(out).toBe(
      `http://127.0.0.1:18790/mcp?callerSessionId=6ea7d115-abcd&host=${DEFAULT_MCP_HOST_LABEL}`,
    )
  })

  it("uses AGENTPROTO_MCP_HOST for the label", () => {
    const out = resolveUpstreamUrl(
      "http://127.0.0.1:18790/mcp",
      "sess_1",
      "claude-desktop",
    )
    expect(out).toBe("http://127.0.0.1:18790/mcp?callerSessionId=sess_1&host=claude-desktop")
  })

  it("appends with & onto a URL that already has a query", () => {
    const out = resolveUpstreamUrl(
      "http://127.0.0.1:18790/mcp?deferred=1&denyTools=terminal_start",
      "sess_1",
      undefined,
    )
    expect(out).toBe(
      "http://127.0.0.1:18790/mcp?deferred=1&denyTools=terminal_start" +
        `&callerSessionId=sess_1&host=${DEFAULT_MCP_HOST_LABEL}`,
    )
  })

  it("never overrides an explicit callerSessionId already in the URL", () => {
    const url = "http://127.0.0.1:18790/mcp?callerSessionId=daemon-minted"
    expect(resolveUpstreamUrl(url, "env-var-id", "claude-desktop")).toBe(url)
  })

  it("leaves an explicit host label alone", () => {
    const url = "http://127.0.0.1:18790/mcp?host=codex"
    expect(resolveUpstreamUrl(url, "sess_1", "claude-desktop")).toBe(
      "http://127.0.0.1:18790/mcp?host=codex&callerSessionId=sess_1",
    )
  })

  it("treats an empty callerSessionId as absent", () => {
    const out = resolveUpstreamUrl("http://127.0.0.1:18790/mcp?callerSessionId=", "sess_1", undefined)
    expect(readCallerSessionId(out)).toBe("sess_1")
  })

  it("drops a session id the daemon would reject (${...} included)", () => {
    const url = "http://127.0.0.1:18790/mcp"
    expect(resolveUpstreamUrl(url, "${CLAUDE_CODE_SESSION_ID}", undefined)).toBe(url)
    expect(resolveUpstreamUrl(url, "has space", undefined)).toBe(url)
    expect(resolveUpstreamUrl(url, "x".repeat(129), undefined)).toBe(url)
    expect(CALLER_SESSION_ID_RE.test("sess_a.b:c-d_1")).toBe(true)
  })

  it("never sends a host label the daemon would reject", () => {
    const out = resolveUpstreamUrl("http://127.0.0.1:18790/mcp", "sess_1", "not a label!")
    expect(out).toBe("http://127.0.0.1:18790/mcp?callerSessionId=sess_1")
  })

  it("survives a malformed URL", () => {
    expect(resolveUpstreamUrl("not a url", "sess_1", undefined)).toBe("not a url")
  })
})
