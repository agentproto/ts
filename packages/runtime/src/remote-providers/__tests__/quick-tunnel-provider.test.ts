/**
 * `cloudflare-quick` must always be hermetic to the LOCAL user's own
 * `~/.cloudflared/config.yml` — if that file carries hostname-specific
 * ingress rules (from an unrelated named tunnel the user set up once),
 * cloudflared's quick-tunnel `--url` forward gets shadowed by them and
 * every request 404s at the edge (`ingressRule=2
 * originService=http_status:404`), even though the tunnel itself looks
 * "up". `quick.ts` works around this by writing its own per-run sentinel
 * config (no `ingress:` key) and passing it via `--config`, which makes
 * cloudflared ignore `~/.cloudflared/config.yml` entirely. This test pins
 * that: the exact argv cloudflared is spawned with, and that the sentinel
 * file it points at carries no `ingress:` key (the thing that would
 * resurrect the shadowing bug if a future edit added one back).
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"

import type { PublicDns } from "../dns-resolver.js"

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    execFile: (
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (err: Error | null, result: { stdout: string; stderr: string }) => void,
    ) => {
      callback(null, { stdout: "cloudflared version 2026.1.0\n", stderr: "" })
    },
  }
})

const spawnCalls: Array<{ argv: string[] }> = []
let lastProc: (EventEmitter & { signalCode?: string }) | undefined
const kills: string[] = []

vi.mock("../cloudflared-spawn.js", () => ({
  spawnCloudflaredUntil: vi.fn(async (argv: string[]) => {
    spawnCalls.push({ argv })
    const proc = Object.assign(new EventEmitter(), {
      pid: 987_654_242,
      exitCode: null as number | null,
      kill: (signal: string) => {
        kills.push(signal)
        proc.exitCode = 0
        proc.emit("exit", 0, signal)
        return true
      },
    })
    lastProc = proc
    return {
      proc,
      match: "https://fake-tunnel-id.trycloudflare.com",
      stopTail: () => {},
    }
  }),
}))

/** Public DNS and HTTPS stand-in: `statuses` answers the HEAD probes in
 *  order (the last one repeats), `null` means the name never resolves. */
function fakePublic(statuses: number[] | null) {
  const probes: Array<{ url: string; address: string }> = []
  const dns: PublicDns = {
    resolve: async () => (statuses ? { kind: "answer", addresses: ["192.0.2.10"] } : { kind: "no-answer" }),
    pinnedFetch: (_hostname, address) => async url => {
      probes.push({ url, address })
      const status = statuses![Math.min(probes.length, statuses!.length) - 1]!
      return {
        status,
        ok: status < 300,
        headers: { get: () => null },
        json: async () => ({}),
        text: async () => "",
      }
    },
    systemLookup: async () => [],
  }
  return { dns, probes }
}

const FAST = { probeTimeoutMs: 100, probeDelayMs: 1 }

// Imported AFTER the mocks above so quick.ts picks up the mocked modules.
const { quickTunnelProvider } = await import("../quick.js")

describe("quickTunnelProvider — hermetic against ~/.cloudflared/config.yml", () => {
  let workspace: string

  afterEach(() => {
    spawnCalls.length = 0
    kills.length = 0
    vi.clearAllMocks()
    if (workspace) rmSync(workspace, { recursive: true, force: true })
  })

  it("spawns with --config <sentinel> --url <target>, and the sentinel carries no ingress key", async () => {
    workspace = mkdtempSync(join(tmpdir(), "quick-provider-test-"))
    const provider = quickTunnelProvider({ ...FAST, publicDns: fakePublic([200]).dns })

    const result = await provider.start({
      target: { host: "127.0.0.1", port: 5173 },
      workspace,
    })

    expect(result.publicUrl).toBe("https://fake-tunnel-id.trycloudflare.com")
    expect(spawnCalls).toHaveLength(1)
    const argv = spawnCalls[0]!.argv

    expect(argv[0]).toBe("tunnel")
    const configIdx = argv.indexOf("--config")
    expect(configIdx).toBeGreaterThanOrEqual(0)
    const configPath = argv[configIdx + 1]!
    expect(argv).toContain("--url")
    expect(argv[argv.indexOf("--url") + 1]).toBe("http://127.0.0.1:5173")

    // The whole point: no top-level `ingress:` key, so `~/.cloudflared/
    // config.yml`'s own ingress rules can never shadow the --url rule
    // cloudflared builds from the inline flag.
    const configBody = readFileSync(configPath, "utf8")
    expect(configBody).not.toMatch(/^ingress:/m)

    await provider.stop()
  })
})

describe("quickTunnelProvider — answered only once the public URL answers", () => {
  let workspace: string

  afterEach(() => {
    kills.length = 0
    if (workspace) rmSync(workspace, { recursive: true, force: true })
  })

  const start = (
    provider: ReturnType<typeof quickTunnelProvider>,
    onHealth?: (health: { state: string; reason?: string }) => void,
  ) => {
    workspace = mkdtempSync(join(tmpdir(), "quick-provider-test-"))
    return provider.start({
      target: { host: "127.0.0.1", port: 5173 },
      workspace,
      ...(onHealth ? { onHealth } : {}),
    })
  }

  it("leaves a slow name running, unanswered, and reports it once it answers", async () => {
    const published = { yet: false }
    const pub = fakePublic([200])
    const answer = pub.dns.resolve
    pub.dns.resolve = async hostname => (published.yet ? answer(hostname) : { kind: "no-answer" })
    const health: string[] = []
    const provider = quickTunnelProvider({ ...FAST, probeTimeoutMs: 20, publicDns: pub.dns })

    await expect(start(provider, h => health.push(h.state))).resolves.toMatchObject({ unanswered: true })
    expect(kills).toEqual([])
    expect(health).toEqual([])

    published.yet = true
    await vi.waitFor(() => expect(health).toEqual(["active"]))
    await provider.stop()
  })

  it("gives up, and stops cloudflared, when the name never appears", async () => {
    const health: Array<{ state: string; reason?: string }> = []
    const provider = quickTunnelProvider({
      ...FAST,
      probeTimeoutMs: 10,
      giveUpMs: 40,
      publicDns: fakePublic(null).dns,
    })

    await start(provider, h => health.push(h))

    await vi.waitFor(() => expect(health).toHaveLength(1))
    expect(health[0]).toMatchObject({ state: "error" })
    expect(health[0]!.reason).toContain("dns not yet visible")
    expect(kills).toContain("SIGTERM")
  })

  it("keeps probing through the edge's tunnel errors, then returns", async () => {
    const pub = fakePublic([530, 530, 200])
    const provider = quickTunnelProvider({ ...FAST, probeTimeoutMs: 5_000, publicDns: pub.dns })

    await expect(start(provider)).resolves.toMatchObject({
      publicUrl: "https://fake-tunnel-id.trycloudflare.com",
    })
    expect(pub.probes).toHaveLength(3)
    expect(pub.probes[0]).toEqual({ url: "https://fake-tunnel-id.trycloudflare.com/", address: "192.0.2.10" })
    await provider.stop()
  })

  it("accepts a refusal from the origin as an answer", async () => {
    const provider = quickTunnelProvider({ ...FAST, publicDns: fakePublic([401]).dns })

    await expect(start(provider)).resolves.toMatchObject({ pid: 987_654_242 })
    await provider.stop()
  })

  it("fails when cloudflared is killed by a signal during the probe", async () => {
    const pub = fakePublic([530])
    const provider = quickTunnelProvider({ publicDns: pub.dns, probeTimeoutMs: 5_000, probeDelayMs: 1 })

    const rejected = expect(start(provider)).rejects.toThrow("cloudflared exited")
    await vi.waitFor(() => expect(pub.probes.length).toBeGreaterThan(0))
    lastProc!.signalCode = "SIGKILL"
    await rejected
  })

  it("fails when cloudflared dies as the probe succeeds", async () => {
    const pub = fakePublic([200])
    const answer = pub.dns.pinnedFetch
    pub.dns.pinnedFetch = (hostname, address) => async (url, init) => {
      lastProc!.signalCode = "SIGKILL"
      return answer(hostname, address)(url, init)
    }
    const provider = quickTunnelProvider({ ...FAST, publicDns: pub.dns })

    await expect(start(provider)).rejects.toThrow("cloudflared exited")
  })

  it("a stop() during the probe aborts the start", async () => {
    const pub = fakePublic([530])
    const provider = quickTunnelProvider({ publicDns: pub.dns, probeTimeoutMs: 5_000, probeDelayMs: 1 })

    const starting = start(provider)
    const rejected = expect(starting).rejects.toThrow("tunnel stopped during startup")
    await vi.waitFor(() => expect(pub.probes.length).toBeGreaterThan(0))
    await provider.stop()
    await rejected
    expect(kills).toContain("SIGTERM")
  })
})
