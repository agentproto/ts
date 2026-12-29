import { describe, it, expect, vi } from "vitest"
import { ensureDaemon, type EnsureDaemonDeps } from "../commands/ensure-daemon.js"
import { callScopedTool } from "../commands/mcp-app.js"
import { DaemonUpstream } from "../commands/mcp-bridge-upstream.js"

const BASE = "http://127.0.0.1:18790"

/** Fake clock + a daemon that turns healthy `upAfterLaunchMs` after launch (never when Infinity). */
function fake(opts: { healthyAtStart?: boolean; upAfterLaunchMs?: number; lock?: boolean } = {}) {
  let t = 0
  let launchedAt: number | undefined
  const deps: EnsureDaemonDeps = {
    health: vi.fn(async () =>
      opts.healthyAtStart === true ||
      (launchedAt !== undefined && t - launchedAt >= (opts.upAfterLaunchMs ?? 0)),
    ),
    launch: vi.fn(() => {
      launchedAt = t
    }),
    acquireLock: vi.fn(async () => opts.lock ?? true),
    releaseLock: vi.fn(async () => {}),
    sleep: vi.fn(async (ms: number) => {
      t += ms
    }),
    now: () => t,
  }
  return deps
}

describe("ensureDaemon", () => {
  it("does not launch when the daemon is healthy", async () => {
    const deps = fake({ healthyAtStart: true })
    expect(await ensureDaemon(BASE, 20_000, deps)).toEqual({ ok: true, launched: false })
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it("launches once for two simultaneous calls", async () => {
    const deps = fake({ upAfterLaunchMs: 900 })
    const [a, b] = await Promise.all([ensureDaemon(BASE, 20_000, deps), ensureDaemon(BASE, 20_000, deps)])
    expect(a).toEqual({ ok: true, launched: true })
    expect(b).toEqual(a)
    expect(deps.launch).toHaveBeenCalledTimes(1)
  })

  it("never launches for a non-loopback daemon", async () => {
    const deps = fake({ upAfterLaunchMs: 0 })
    const res = await ensureDaemon("http://daemon.example.com:18790", 20_000, deps)
    expect(res.ok).toBe(false)
    expect(deps.launch).not.toHaveBeenCalled()
  })

  it("does not launch when another process holds the lock, and waits for health", async () => {
    const deps = fake({ lock: false })
    const res = await ensureDaemon(BASE, 1_000, deps)
    expect(deps.launch).not.toHaveBeenCalled()
    expect(res.ok).toBe(false)
  })

  it("returns a clear message naming the command when the delay is exceeded", async () => {
    const deps = fake({ upAfterLaunchMs: Number.POSITIVE_INFINITY })
    const res = await ensureDaemon(BASE, 20_000, deps)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.message).toContain("within 20s")
      expect(res.message).toContain("agentproto daemon start")
    }
    expect(deps.releaseLock).toHaveBeenCalled()
  })
})

describe("mcp-app --ensure-daemon", () => {
  it("retries the call after ensure succeeds; reports the ensure error otherwise", async () => {
    const ok = { content: [{ type: "text", text: "hi" }] }
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(new Response(JSON.stringify(ok), { status: 200 }))
    // The daemon-home probe on /health is not one of the calls under test: it answers without a home.
    vi.stubGlobal("fetch", (input: unknown, init?: unknown) =>
      String(input).endsWith("/health")
        ? Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200 }))
        : fetchMock(input, init))
    try {
      const ensure = vi.fn(async () => ({ ok: true as const }))
      expect(await callScopedTool("http://x/apps/a/tool-call", "t", {}, {}, ensure)).toEqual(ok)
      expect(ensure).toHaveBeenCalledTimes(1)

      fetchMock.mockReset().mockRejectedValue(new Error("ECONNREFUSED"))
      const res = await callScopedTool("http://x/apps/a/tool-call", "t", {}, {}, async () => ({
        ok: false as const,
        message: "daemon down; Start it: agentproto daemon start",
      }))
      expect(res.isError).toBe(true)
      expect(res.content[0]!.text).toContain("agentproto daemon start")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("does not ensure when the daemon answers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ content: [] }), { status: 200 })))
    try {
      const ensure = vi.fn(async () => ({ ok: true as const }))
      await callScopedTool("http://x/apps/a/tool-call", "t", {}, {}, ensure)
      expect(ensure).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("mcp-bridge --ensure-daemon", () => {
  it("start() returns at once and runs ensure in the background (initialize never waits on it)", async () => {
    let release!: () => void
    const ensure = vi.fn(() => new Promise<void>(r => (release = r)))
    const up = new DaemonUpstream("http://127.0.0.1:1/mcp", "x", {}, 50, () => {}, ensure)
    up.start()
    expect(ensure).toHaveBeenCalledTimes(1)
    release()
    await up.close()
  })
})
