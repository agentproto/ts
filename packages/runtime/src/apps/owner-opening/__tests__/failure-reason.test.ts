/**
 * The audit word of a failed owner page call: a shape from the tool's own answer, never its text — a sentence that names a host path, a driver's
 * stderr, a stack or the owner's data must come out as fixed words.
 */
import { describe, expect, it } from "vitest"

import { OWNER_REFUSAL_SURFACES, ownerFailureReason, refusalWhere } from "../failure-reason.js"

const says = (text: string) => ({ isError: true, content: [{ type: "text", text }] })
const json = (body: unknown) => ({ isError: true, content: [{ type: "text", text: JSON.stringify(body) }] })

describe("why an owner's page call failed", () => {
  it("keeps the code a refusal gives", () => {
    expect(ownerFailureReason(says("auth_profile_denied: the wallet is not configured"))).toBe("auth_profile_denied")
    expect(ownerFailureReason(json({ error: "sandbox_provider_not_found", message: "no such provider" }))).toBe("sandbox_provider_not_found")
    expect(ownerFailureReason(json({ ok: false, error: "call_failed", message: "The call could not be completed." }))).toBe("call_failed")
    // The MCP client's own prefix (a schema refusal) and its JSON-RPC code.
    expect(ownerFailureReason(says('MCP error -32602: Input validation error: [{"path":["access"]}]'))).toBe("tool_error")
  })

  it("says what a `no <thing>` refusal was about, in words that may be printed", () => {
    expect(ownerFailureReason(says('agent_start: no auth profile "Claude Subs Agentik" is configured.'))).toBe("agent_start:refused/auth_profile")
    expect(ownerFailureReason(says("agent_start: `adapter` \"opencode\" was not found."))).toBe("agent_start:tool_error")
    expect(ownerFailureReason(says("agent_start: harness is required."))).toBe("agent_start:tool_error")
  })

  it("never prints a path, an address, a secret or the owner's own words", () => {
    const leaking = [
      "app_tool_call: read /Users/someone/.agentproto/config.json failed",
      "agent_start: spawn failed at https://gw.example/v1 with token sk-live-0123456789abcdef",
      "agent_start: no profile named whatever-the-owner-typed",
      "ENOENT: no such file or directory, open '/private/var/folders/xyz/session.log'",
      "driver stderr: Error: EACCES: permission denied",
      "agent_start: no api-key-for-provider-is-abcdef0123456789abcdef0123456789",
    ]
    for (const text of leaking) {
      const reason = ownerFailureReason(says(text))!
      expect(reason, text).not.toMatch(/[\/\\]/)
      expect(reason, text).not.toContain("private")
      expect(reason, text).not.toContain("whatever-the-owner-typed")
      expect(reason, text).not.toContain("0123456789abcdef")
      expect(reason, text).toMatch(/^[a-z][a-z0-9_]*(?::[a-z0-9_]+)?(?:\/[a-z0-9_]+)?$/)
    }
    expect(ownerFailureReason(says("ENOENT: no such file or directory, open '/private/var/folders/xyz/session.log'"))).toBe("tool_error")
  })

  it("reads through a page dispatcher's envelope, and answers nothing when there is no text", () => {
    expect(ownerFailureReason(json({ isError: true, content: [{ type: "text", text: "agent_start: no such workspace" }] }))).toBe("agent_start:refused/such_workspace")
    expect(ownerFailureReason({ isError: true, content: [] })).toBeUndefined()
    expect(ownerFailureReason({ isError: true })).toBeUndefined()
    expect(ownerFailureReason(undefined)).toBeUndefined()
  })
})

describe("what the page can tell the person to do", () => {
  // One closed set (OWNER_REFUSAL_SURFACES), and each of its members is reachable from a real answer.
  it("reads the surface from the ground words of the shape", () => {
    expect(refusalWhere("agent_start:refused/opencode_login")).toBe("sign_in")
    expect(refusalWhere("agent_start:refused/auth_profile")).toBe("choose_account")
    expect(refusalWhere("auth_profile_denied")).toBe("choose_account")
    expect(refusalWhere("agent_start:refused/opencode_login")).toBe("sign_in")
    expect(refusalWhere("agent_start:refused/not_installed")).toBe("daemon_package")
    expect(refusalWhere("agent_start:refused/model")).toBe("choose_model")
    expect(OWNER_REFUSAL_SURFACES).toEqual(["sign_in", "daemon_package", "choose_account", "choose_model"])
  })

  it("matches whole words only, so a longer word never surfaces a refusal", () => {
    expect(refusalWhere("agent_start:refused/rerouted")).toBeUndefined()
    expect(refusalWhere("agent_start:refused/accounting")).toBeUndefined()
    expect(refusalWhere("agent_start:refused/acknowledged")).toBeUndefined()
  })

  it("never invents a surface for an answer it could not read", () => {
    for (const reason of [undefined, "tool_error", "agent_start:tool_error"]) expect(refusalWhere(reason), String(reason)).toBeUndefined()
  })
})
