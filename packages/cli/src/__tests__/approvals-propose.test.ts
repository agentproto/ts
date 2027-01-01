/**
 * `agentproto approvals propose`, with the daemon, the terminal, the file and the environment handed in. Every value is invented.
 */
import { describe, expect, it } from "vitest"

import { runApprovalsPropose, type ProposeDeps } from "../commands/approvals-propose.js"
import { plain } from "../util/plain-text.js"

const RULES = { defaults: { "*": "allow" } }

function rig(over: Partial<ProposeDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  const calls = { read: 0, discover: 0, posted: [] as Array<{ path: string; body: unknown }> }
  const deps: Partial<ProposeDeps> = {
    env: {},
    out: t => void out.push(t),
    err: t => void err.push(t),
    interactive: () => true,
    read: async () => { calls.read++; return JSON.stringify(RULES) },
    discover: async () => { calls.discover++; return { found: { url: "http://127.0.0.1:4711", token: "daemon-token" }, stale: [] } },
    post: async (_b, _t, path, body) => { calls.posted.push({ path, body }); return { status: 200, body: JSON.stringify({ ok: true, id: "apr_abc123", payloadHash: "f" }) } },
    ...over,
  }
  return { deps, calls, text: () => [...out, ...err].join("") }
}

describe("agentproto approvals propose", () => {
  it("sends the file's block and the reason, and prints the id", async () => {
    const r = rig()
    expect(await runApprovalsPropose(["rules.json", "--reason", "first set"], r.deps)).toBe(0)
    expect(r.calls.posted).toEqual([{ path: "/approvals/rules/request", body: { rules: RULES, reason: "first set" } }])
    expect(r.text()).toContain("agentproto approvals confirm apr_abc123")
  })
  it.each([
    ["a session id", { AGENTPROTO_SESSION_ID: "sess_x" }],
    ["a session token file", { AGENTPROTO_SESSION_TOKEN_FILE: "/tmp/token" }],
    ["a process the daemon started", { AGENTPROTO_DAEMON_PID: "1" }],
  ])("is refused with %s, even with the daemon's token around, before anything is read", async (_n, env) => {
    const r = rig({ env: { ...env, AGENTPROTO_TOKEN: "daemon-token" } })
    expect(await runApprovalsPropose(["rules.json"], r.deps)).toBe(2)
    expect(r.calls).toMatchObject({ read: 0, discover: 0, posted: [] })
  })
  it("is refused without a terminal", async () => {
    const r = rig({ interactive: () => false })
    expect(await runApprovalsPropose(["rules.json"], r.deps)).toBe(2)
    expect(r.calls).toMatchObject({ read: 0, posted: [] })
  })
  it("sends nothing for a file that is not JSON, or a daemon that is not local", async () => {
    const bad = rig({ read: async () => "{" })
    expect(await runApprovalsPropose(["rules.json"], bad.deps)).toBe(2)
    const far = rig({ discover: async () => ({ found: { url: "http://daemon.example:4711" }, stale: [] }) })
    expect(await runApprovalsPropose(["rules.json"], far.deps)).toBe(2)
    expect([...bad.calls.posted, ...far.calls.posted]).toEqual([])
  })
})

describe("what the terminal shows", () => {
  it("writes out the invisible characters above the basic plane", () => {
    for (const code of [0xe0041, 0xe0100, 0x1d173]) expect(plain(String.fromCodePoint(code))).toMatch(/^\\u/)
  })
})
