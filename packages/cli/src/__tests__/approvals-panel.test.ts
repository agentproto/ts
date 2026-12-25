/**
 * `agentproto approvals panel`, driven through its entry point with the daemon, the browser and the environment handed in.
 * Every value is invented.
 */
import { describe, expect, it, vi } from "vitest"

import { runApprovalsPanel, type PanelDeps } from "../commands/approvals-panel.js"
import type { DaemonDiscoveryReport } from "../commands/_daemon-helpers.js"

const CODE = `arc_${"Q".repeat(43)}`
const ok = { status: 200, body: JSON.stringify({ ok: true, code: CODE, expiresInSeconds: 60 }) }

const found = (endpoint: { url: string; token?: string } | null): DaemonDiscoveryReport => ({ found: endpoint, stale: [] })

function rig(over: Partial<PanelDeps> = {}) {
  const out: string[] = []
  const err: string[] = []
  const calls = { discover: 0, grant: [] as Array<[string, string | undefined]>, open: [] as string[] }
  const deps: Partial<PanelDeps> = {
    env: {},
    out: t => void out.push(t),
    err: t => void err.push(t),
    discover: async () => { calls.discover++; return found({ url: "http://127.0.0.1:4711", token: "daemon-token" }) },
    grant: async (url, token) => { calls.grant.push([url, token]); return ok },
    open: async address => { calls.open.push(address); return true },
    ...over,
  }
  return { deps, out, err, calls, text: () => [...out, ...err].join("") }
}

describe("agentproto approvals panel", () => {
  it("opens the browser on the panel's address, with the code in the fragment, and prints neither the address nor the code", async () => {
    const r = rig()
    expect(await runApprovalsPanel([], r.deps)).toBe(0)
    expect(r.calls.grant).toEqual([["http://127.0.0.1:4711", "daemon-token"]])
    expect(r.calls.open).toEqual([`http://127.0.0.1:4711/apps/%40agentproto%2Fapprovals/ui#code=${CODE}`])
    expect(new URL(r.calls.open[0]!).search).toBe("")
    expect(r.text()).not.toContain(CODE)
    expect(r.text()).not.toContain("http://")
    expect(r.text()).toMatch(/15 minutes/)
    expect(r.text()).toMatch(/reload/)
  })

  it("prints the address, once and with its code, when the browser did not open", async () => {
    const r = rig({ open: async () => false })
    expect(await runApprovalsPanel([], r.deps)).toBe(0)
    expect(r.out.join("")).toContain(`#code=${CODE}`)
    expect(r.out.join("").split(CODE)).toHaveLength(2)
    expect(r.err.join("")).not.toContain(CODE)
  })

  it("--print prints the address and opens nothing", async () => {
    const r = rig()
    expect(await runApprovalsPanel(["--print"], r.deps)).toBe(0)
    expect(r.out.join("")).toBe(`http://127.0.0.1:4711/apps/%40agentproto%2Fapprovals/ui#code=${CODE}\n`)
    expect(r.calls.open).toEqual([])
    expect(r.err.join("")).not.toContain(CODE)
  })

  it("refuses inside an agent session before it looks for the daemon or asks for a code", async () => {
    const r = rig({ env: { AGENTPROTO_SESSION_ID: "sess_abc" } })
    expect(await runApprovalsPanel([], r.deps)).toBe(2)
    expect(await runApprovalsPanel(["--print"], r.deps)).toBe(2)
    expect(r.calls.discover).toBe(0)
    expect(r.calls.grant).toEqual([])
    expect(r.calls.open).toEqual([])
    expect(r.err.join("")).toMatch(/agent session/)
    expect(r.text()).not.toContain(CODE)
  })

  it("refuses a daemon that is not at a local address, and asks nothing of it", async () => {
    for (const url of ["http://192.0.2.7:4711", "https://daemon.example", "not a url"]) {
      const r = rig({ discover: async () => found({ url }) })
      expect(await runApprovalsPanel([], r.deps), url).toBe(2)
      expect(r.calls.grant).toEqual([])
    }
  })

  it("says what to do when the daemon refuses or is busy, and opens nothing", async () => {
    const refused = rig({ grant: async () => ({ status: 403, body: JSON.stringify({ error: "operator_proof_required", message: "x" }) }) })
    expect(await runApprovalsPanel([], refused.deps)).toBe(2)
    expect(refused.err.join("")).toMatch(/your own terminal/)
    const old = rig({ grant: async () => ({ status: 404, body: JSON.stringify({ error: "not_found" }) }) })
    expect(await runApprovalsPanel([], old.deps)).toBe(2)
    expect(old.err.join("")).toMatch(/too old.*update/)
    expect(old.calls.open).toEqual([])
    const busy = rig({ grant: async () => ({ status: 429, body: "{}" }) })
    expect(await runApprovalsPanel([], busy.deps)).toBe(2)
    expect(busy.err.join("")).toMatch(/minute/)
    const odd = rig({ grant: async () => ({ status: 200, body: "{}" }) })
    expect(await runApprovalsPanel([], odd.deps)).toBe(2)
    for (const r of [refused, old, busy, odd]) expect(r.calls.open).toEqual([])
  })

  it("says which runtime files are stale when no daemon is alive, through its own output and not the process's", async () => {
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, "write")
    const stale = [{ path: "/home/x/daemons/4711.json", pid: 4242, mtime: new Date(Date.now() - 3_600_000) }]
    const r = rig({ discover: async () => ({ found: null, stale }) })
    expect(await runApprovalsPanel([], r.deps)).toBe(2)
    written.push(...r.err)
    const text = written.join("")
    expect(text).toMatch(/no daemon found/)
    expect(text).toContain("found 1 stale runtime.json file(s)")
    expect(text).toContain("rm /home/x/daemons/4711.json")
    expect(r.calls.grant).toEqual([])
    expect(r.out).toEqual([])
    // Nothing went around `deps.err`.
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("fails clearly with no daemon, with a network error, and with an argument it does not know", async () => {
    const none = rig({ discover: async () => found(null) })
    expect(await runApprovalsPanel([], none.deps)).toBe(2)
    expect(none.err.join("")).toMatch(/no daemon found/)
    expect(none.calls.grant).toEqual([])
    const down = rig({ grant: async () => { throw new Error("connect ECONNREFUSED") } })
    expect(await runApprovalsPanel([], down.deps)).toBe(2)
    expect(down.calls.open).toEqual([])
    const bad = rig()
    expect(await runApprovalsPanel(["--code=x"], bad.deps)).toBe(2)
    expect(bad.calls.grant).toEqual([])
  })
})
