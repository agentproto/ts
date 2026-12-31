/**
 * `agentproto tunnel start|restart <id-or-name>` and `tunnel create
 * --no-autostart` against a fake daemon (mocked _daemon-helpers).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { runTunnel } from "../commands/tunnel.js"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_daemon-helpers.js")>()
  return {
    ...orig,
    discoverDaemon: vi.fn(),
    httpPostJson: vi.fn(),
    printNoDaemonError: vi.fn(),
  }
})

vi.mock("../commands/_tunnel-binary.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../commands/_tunnel-binary.js")>()
  return { ...orig, cloudflaredOnPath: vi.fn(() => true) }
})

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpPostJson = vi.mocked(helpers.httpPostJson)
const printNoDaemonError = vi.mocked(helpers.printNoDaemonError)
const binary = await import("../commands/_tunnel-binary.js")
const cloudflaredOnPath = vi.mocked(binary.cloudflaredOnPath)

const descriptor = {
  id: "tun_abc12345",
  name: "relay",
  provider: "cloudflare-provisioned",
  targetHost: "127.0.0.1",
  targetPort: 4000,
  publicUrl: "https://relay.example.test",
  url: "https://relay.example.test",
  status: "active",
  pid: 4242,
  createdAt: "2026-01-01T00:00:00.000Z",
  hostname: "relay.example.test",
  autostart: true,
  access: "public",
}

describe("agentproto tunnel start", () => {
  let out: string[]
  let err: string[]
  let spies: Array<{ mockRestore(): void }>

  beforeEach(() => {
    out = []
    err = []
    spies = [
      vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => (out.push(String(c)), true)),
      vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => (err.push(String(c)), true)),
    ]
    discoverDaemon.mockResolvedValue({ found: { url: "http://127.0.0.1:18790", token: "tok" }, stale: [] })
    httpPostJson.mockResolvedValue(descriptor)
    cloudflaredOnPath.mockReturnValue(true)
  })

  afterEach(() => {
    for (const s of spies) s.mockRestore()
    vi.resetAllMocks()
  })

  it("POSTs /tunnels/:id-or-name/start and prints the updated descriptor", async () => {
    const code = await runTunnel(["start", "relay"])
    expect(code).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/tunnels/relay/start",
      {},
      "tok",
    )
    expect(out.join("")).toContain("tunnel started")
    expect(out.join("")).toContain("id=tun_abc12345")
    expect(out.join("")).toContain("https://relay.example.test")
  })

  it("accepts restart as an alias and --json emits the raw descriptor", async () => {
    const code = await runTunnel(["restart", "relay", "--json"])
    expect(code).toBe(0)
    expect(JSON.parse(out.join(""))).toEqual(descriptor)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/tunnels/relay/start",
      {},
      "tok",
    )
  })

  it("missing target exits 2 without calling the daemon", async () => {
    const code = await runTunnel(["start"])
    expect(code).toBe(2)
    expect(httpPostJson).not.toHaveBeenCalled()
    expect(err.join("")).toContain("missing id or name")
  })

  it("no daemon exits 2", async () => {
    discoverDaemon.mockResolvedValue({ found: null, stale: [] })
    const code = await runTunnel(["start", "relay"])
    expect(code).toBe(2)
    expect(printNoDaemonError).toHaveBeenCalled()
    expect(httpPostJson).not.toHaveBeenCalled()
  })

  it("unknown tunnel (HTTP 404) exits 2 with a hint", async () => {
    httpPostJson.mockRejectedValue(new Error('HTTP 404: {"error":"tunnel_not_found"}'))
    const code = await runTunnel(["start", "nope"])
    expect(code).toBe(2)
    expect(err.join("")).toContain('no tunnel "nope"')
  })

  it("already-active tunnel (HTTP 409) exits 1 and surfaces the daemon message", async () => {
    httpPostJson.mockRejectedValue(
      new Error('HTTP 409: {"error":"tunnel_already_active","message":"tunnel \\"relay\\" is already active"}'),
    )
    const code = await runTunnel(["start", "relay"])
    expect(code).toBe(1)
    expect(err.join("")).toContain("already active")
  })

  it("create --no-autostart sends autostart:false", async () => {
    const code = await runTunnel([
      "create",
      "--port",
      "4000",
      "--provider",
      "cloudflare-provisioned",
      "--no-autostart",
    ])
    expect(code).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/tunnels",
      { targetPort: 4000, provider: "cloudflare-provisioned", autostart: false },
      "tok",
    )
  })

  it("create fails before POSTing when cloudflared is missing locally, with install hints", async () => {
    cloudflaredOnPath.mockReturnValue(false)
    const code = await runTunnel(["create", "--port", "4000"])
    expect(code).toBe(1)
    expect(httpPostJson).not.toHaveBeenCalled()
    expect(err.join("")).toContain("cloudflared not found on PATH")
    expect(err.join("")).toContain("brew install cloudflared")
    expect(err.join("")).toContain("github.com/cloudflare/cloudflared/releases")
  })

  it("create surfaces a daemon create failure message without the raw JSON envelope", async () => {
    httpPostJson.mockRejectedValue(
      new Error(
        'HTTP 500: {"error":"create_failed","message":"cloudflared not found on PATH. Install it first: brew install cloudflared"}',
      ),
    )
    const code = await runTunnel(["create", "--port", "4000"])
    expect(code).toBe(1)
    expect(err.join("")).toContain("cloudflared not found on PATH")
    expect(err.join("")).toContain("(create_failed, HTTP 500)")
  })

  it("create skips the local cloudflared preflight for a non-cloudflared provider", async () => {
    cloudflaredOnPath.mockReturnValue(false)
    const code = await runTunnel(["create", "--port", "4000", "--provider", "ngrok"])
    expect(code).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://127.0.0.1:18790/tunnels",
      { targetPort: 4000, provider: "ngrok" },
      "tok",
    )
  })

  it("create skips the local cloudflared preflight for a non-loopback daemon URL", async () => {
    cloudflaredOnPath.mockReturnValue(false)
    discoverDaemon.mockResolvedValue({ found: { url: "http://10.0.0.5:18790", token: "tok" }, stale: [] })
    const code = await runTunnel(["create", "--port", "4000"])
    expect(code).toBe(0)
    expect(httpPostJson).toHaveBeenCalledWith(
      "http://10.0.0.5:18790/tunnels",
      { targetPort: 4000 },
      "tok",
    )
  })

  it("create skips the local cloudflared preflight when AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK=1", async () => {
    cloudflaredOnPath.mockReturnValue(false)
    process.env.AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK = "1"
    try {
      const code = await runTunnel(["create", "--port", "4000"])
      expect(code).toBe(0)
      expect(httpPostJson).toHaveBeenCalled()
    } finally {
      delete process.env.AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK
    }
  })

  it("classifies providers and loopback daemon URLs for the preflight", () => {
    expect(binary.providerNeedsCloudflared(undefined)).toBe(true)
    expect(binary.providerNeedsCloudflared("named")).toBe(true)
    expect(binary.providerNeedsCloudflared("cloudflare-managed")).toBe(true)
    expect(binary.providerNeedsCloudflared("cloudflare-provisioned")).toBe(true)
    expect(binary.providerNeedsCloudflared("cloudflare-token")).toBe(true)
    expect(binary.providerNeedsCloudflared("ngrok")).toBe(false)
    expect(binary.isLoopbackDaemonUrl("http://127.0.0.1:18790")).toBe(true)
    expect(binary.isLoopbackDaemonUrl("http://localhost:18790")).toBe(true)
    expect(binary.isLoopbackDaemonUrl("http://10.0.0.5:18790")).toBe(false)
    expect(binary.isLoopbackDaemonUrl("not a url")).toBe(false)
  })
})
