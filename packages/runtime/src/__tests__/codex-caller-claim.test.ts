import { describe, expect, it } from "vitest"
import { resolveCodexThreadClaim } from "../codex-caller-claim.js"

const THREAD = "01a2290b-623b-7f92-901f-4c0fe3d1a7ef"
const codex = { id: "sess_child", adapterSessionId: THREAD, command: "npx -y @agentclientprotocol/codex-acp@2.12.0" }
const sessions = (rows: (typeof codex)[]) => ({ list: () => rows })

describe("resolveCodexThreadClaim", () => {
  it("maps a codex thread claim to the daemon session that owns the thread", () => {
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([codex]))).toBe("sess_child")
  })
  it("leaves an unknown thread as an external claim", () => {
    expect(resolveCodexThreadClaim("codex:other", sessions([codex]))).toBe("codex:other")
  })
  it("ignores a non-codex session that happens to share the id", () => {
    const cc = { ...codex, command: "npx claude-agent-acp" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([cc]))).toBe(`codex:${THREAD}`)
  })
  it("stays external when the thread is ambiguous", () => {
    const twin = { ...codex, id: "sess_twin" }
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, sessions([codex, twin]))).toBe(`codex:${THREAD}`)
  })
  it("passes other claims through", () => {
    expect(resolveCodexThreadClaim("sess_x", sessions([codex]))).toBe("sess_x")
    expect(resolveCodexThreadClaim(undefined, sessions([codex]))).toBeUndefined()
    expect(resolveCodexThreadClaim(`codex:${THREAD}`, undefined)).toBe(`codex:${THREAD}`)
  })
})
