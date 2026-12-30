import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TunnelRegistry, type TunnelDescriptor } from "../tunnels/registry.js"
import type { RemoteProvider, ProviderStartOptions } from "../remote-providers/types.js"

/**
 * Build a mock RemoteProvider. `startUrl` is the publicUrl it resolves with.
 * Pass `failStart: true` to make start() reject.
 */
function makeMockProvider(opts: {
  startUrl?: string
  failStart?: boolean
} = {}): RemoteProvider & {
  startCalled: number
  stopCalled: number
} {
  let startCalled = 0
  let stopCalled = 0

  return {
    id: "quick",
    startCalled: 0,
    stopCalled: 0,
    async start(_opts: ProviderStartOptions) {
      startCalled++
      ;(this as { startCalled: number }).startCalled = startCalled
      if (opts.failStart) throw new Error("mock start failure")
      return { publicUrl: opts.startUrl ?? "https://test.trycloudflare.com", pid: 12345 }
    },
    async stop() {
      stopCalled++
      ;(this as { stopCalled: number }).stopCalled = stopCalled
    },
  }
}

/**
 * Build a TunnelRegistry wired with a mock provider factory so no real
 * cloudflared binary is needed.
 */
// Every `create()` now also starts a REAL link-guard HTTP listener (see
// link-guard.ts) in front of the mock provider's target — `access: "public"`
// is the only path that skips it. Track every registry this factory builds
// so the top-level `afterEach` can `shutdown()` it, closing those listeners;
// otherwise a leaked-but-harmless socket per test is still a socket.
const liveRegistries: TunnelRegistry[] = []

function makeRegistry(tmp: string, providerOverride?: RemoteProvider) {
  const persistPath = join(tmp, "tunnels.json")
  // Monkey-patch the private factory via a subclass trick is brittle;
  // instead we use dependency-inversion via the `_providerFactory` seam
  // we'll add to TunnelRegistry for tests. Since TunnelRegistry is in
  // our own package we can test it with a lighter approach: export the
  // factory type and accept it as an option in a test-only constructor
  // parameter. We use a local wrapper here to keep production code clean.
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return providerOverride ?? makeMockProvider()
    }
  })({ persistPath, workspace: tmp })
  liveRegistries.push(reg)
  return { reg, persistPath }
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function createOne(
  reg: TunnelRegistry,
  opts: { targetPort?: number; name?: string } = {},
): Promise<TunnelDescriptor> {
  return reg.create({
    targetPort: opts.targetPort ?? 3000,
    ...(opts.name ? { name: opts.name } : {}),
  })
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe("TunnelRegistry", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tunnel-reg-test-"))
    // Prevent real cloudflared from being invoked — the tests use mock providers
    // injected via the subclass seam, but assertCloudflaredOnPath is called
    // inside quickTunnelProvider.start(); we never reach that path in tests
    // since the mock overrides start().
  })

  afterEach(async () => {
    await Promise.allSettled(liveRegistries.splice(0).map(r => r.shutdown()))
    rmSync(tmp, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  // ── create ──────────────────────────────────────────────────────────────────

  it("create returns a descriptor with active status and public URL", async () => {
    const mock = makeMockProvider({ startUrl: "https://abc.trycloudflare.com" })
    const { reg } = makeRegistry(tmp, mock)

    const desc = await reg.create({ targetPort: 4000 })

    expect(desc.status).toBe("active")
    expect(desc.publicUrl).toBe("https://abc.trycloudflare.com")
    expect(desc.targetPort).toBe(4000)
    expect(desc.targetHost).toBe("127.0.0.1")
    expect(desc.pid).toBe(12345)
    expect(desc.provider).toBe("quick")
    expect(desc.id).toBeTruthy()
    expect(desc.createdAt).toBeTruthy()
  })

  it("create stores descriptor in the registry", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg)

    const fetched = reg.get(desc.id)
    expect(fetched).toBeDefined()
    expect(fetched?.id).toBe(desc.id)
  })

  it("create with name stores the friendly slug", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg, { name: "my-service" })

    expect(desc.name).toBe("my-service")
  })

  it("create rejects duplicate active name", async () => {
    const { reg } = makeRegistry(tmp)
    await createOne(reg, { name: "conflict" })

    await expect(createOne(reg, { name: "conflict" })).rejects.toThrow(
      /already in use/,
    )
  })

  it("create leaves no ghost descriptor when provider start() throws", async () => {
    const mock = makeMockProvider({ failStart: true })
    const { reg, persistPath } = makeRegistry(tmp, mock)

    await expect(reg.create({ targetPort: 9999 })).rejects.toThrow("mock start failure")

    // A create that fails to start is rolled back: nothing is registered or persisted.
    expect(reg.list()).toHaveLength(0)
    expect(existsSync(persistPath)).toBe(true)
    const persisted = JSON.parse(readFileSync(persistPath, "utf8")) as { tunnels?: unknown[] }
    expect(persisted.tunnels ?? []).toHaveLength(0)
  })

  it("create keeps the error descriptor when a remote-state provider fails so purge can clean it up", async () => {
    const mock = makeMockProvider({ failStart: true })
    const { reg } = makeRegistry(tmp, mock)

    await expect(
      reg.create({ targetPort: 4001, provider: "cloudflare-managed", hostname: "app.example.test", public: true }),
    ).rejects.toThrow("mock start failure")

    expect(reg.list()).toHaveLength(1)
    expect(reg.list()[0]).toMatchObject({
      provider: "cloudflare-managed",
      status: "error",
      lastError: expect.stringContaining("mock start failure"),
    })
  })

  it("create notifies change listeners when it rolls back a failed start", async () => {
    const mock = makeMockProvider({ failStart: true })
    const { reg } = makeRegistry(tmp, mock)
    const seen: number[] = []
    reg.onChange(() => seen.push(reg.list().length))

    await expect(reg.create({ targetPort: 4002 })).rejects.toThrow("mock start failure")

    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen.at(-1)).toBe(0)
  })

  // ── list ─────────────────────────────────────────────────────────────────────

  it("list returns all descriptors", async () => {
    const { reg } = makeRegistry(tmp)
    await createOne(reg, { targetPort: 3000 })
    await createOne(reg, { targetPort: 4000 })

    const list = reg.list()
    expect(list).toHaveLength(2)
    expect(list.map(t => t.targetPort)).toEqual(expect.arrayContaining([3000, 4000]))
  })

  it("list returns copies — mutation does not affect registry", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg)

    const list = reg.list()
    ;(list[0] as TunnelDescriptor).status = "stopped"

    // Registry-internal copy untouched
    expect(reg.get(desc.id)?.status).toBe("active")
  })

  // ── get / findByIdOrName ─────────────────────────────────────────────────────

  it("get returns undefined for unknown id", () => {
    const { reg } = makeRegistry(tmp)
    expect(reg.get("no-such-id")).toBeUndefined()
  })

  it("findByIdOrName resolves by id", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg)

    const found = reg.findByIdOrName(desc.id)
    expect(found?.id).toBe(desc.id)
  })

  it("findByIdOrName resolves by name", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg, { name: "vite-preview" })

    const found = reg.findByIdOrName("vite-preview")
    expect(found?.id).toBe(desc.id)
  })

  it("findByIdOrName returns undefined for unknown name", () => {
    const { reg } = makeRegistry(tmp)
    expect(reg.findByIdOrName("no-such-name")).toBeUndefined()
  })

  // ── stop ─────────────────────────────────────────────────────────────────────

  it("stop marks descriptor as stopped", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg)

    const ok = await reg.stop(desc.id)

    expect(ok).toBe(true)
    expect(reg.get(desc.id)?.status).toBe("stopped")
    expect(reg.get(desc.id)?.stoppedAt).toBeTruthy()
  })

  it("stop by name works", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg, { name: "my-tunnel" })

    const ok = await reg.stop("my-tunnel")

    expect(ok).toBe(true)
    expect(reg.get(desc.id)?.status).toBe("stopped")
  })

  it("stop returns false for unknown id", async () => {
    const { reg } = makeRegistry(tmp)
    const ok = await reg.stop("no-such-id")
    expect(ok).toBe(false)
  })

  it("stop is idempotent on already-stopped tunnel", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await createOne(reg)

    await reg.stop(desc.id)
    const ok = await reg.stop(desc.id)

    expect(ok).toBe(true)
    expect(reg.get(desc.id)?.status).toBe("stopped")
  })

  // ── shutdown ──────────────────────────────────────────────────────────────────

  it("shutdown stops all active tunnels", async () => {
    const { reg } = makeRegistry(tmp)
    const a = await createOne(reg, { targetPort: 3000 })
    const b = await createOne(reg, { targetPort: 4000 })

    await reg.shutdown()

    expect(reg.get(a.id)?.status).toBe("stopped")
    expect(reg.get(b.id)?.status).toBe("stopped")
  })

  // ── persistence / GHOST on reload ────────────────────────────────────────────

  it("loads historical descriptors from tunnels.json on boot", () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_aaaaaaaa",
            provider: "quick",
            targetHost: "127.0.0.1",
            targetPort: 3000,
            publicUrl: "https://old.trycloudflare.com",
            status: "stopped",
            pid: null,
            createdAt: "2026-01-01T00:00:00Z",
            stoppedAt: "2026-01-01T01:00:00Z",
          },
        ],
      }),
    )

    const { reg } = makeRegistry(tmp)
    const list = reg.list()

    expect(list).toHaveLength(1)
    expect(list[0]?.id).toBe("tun_aaaaaaaa")
    expect(list[0]?.status).toBe("stopped")
  })

  it("marks formerly-active tunnels as stopped on reload (GHOST pattern)", () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_bbbbbbbb",
            provider: "quick",
            targetHost: "127.0.0.1",
            targetPort: 5000,
            publicUrl: "https://ghost.trycloudflare.com",
            status: "active",
            pid: 987_749_999,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    )

    const { reg } = makeRegistry(tmp)
    const desc = reg.findByIdOrName("tun_bbbbbbbb")

    expect(desc).toBeDefined()
    expect(desc?.status).toBe("stopped")
    expect(desc?.pid).toBeNull()
    expect(desc?.stoppedAt).toBeTruthy()
  })

  it("marks formerly-starting tunnels as stopped on reload", () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_cccccccc",
            provider: "quick",
            targetHost: "127.0.0.1",
            targetPort: 6000,
            publicUrl: "",
            status: "starting",
            pid: null,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    )

    const { reg } = makeRegistry(tmp)
    const desc = reg.get("tun_cccccccc")
    expect(desc?.status).toBe("stopped")
  })

  it("persists tunnels.json after create", async () => {
    const persistPath = join(tmp, "tunnels.json")
    const { reg } = makeRegistry(tmp)

    await createOne(reg)

    // Wait for the debounced write (1.5s) — flush immediately via shutdown
    await reg.shutdown()

    expect(existsSync(persistPath)).toBe(true)
    const raw = JSON.parse(
      require("fs").readFileSync(persistPath, "utf8"),
    ) as { tunnels: TunnelDescriptor[] }
    expect(raw.tunnels).toHaveLength(1)
  })

  it("never persists the signed url (bearer token) to tunnels.json", async () => {
    const persistPath = join(tmp, "tunnels.json")
    const { reg } = makeRegistry(tmp)

    const desc = await createOne(reg)
    expect(desc.url).toMatch(/\?t=.+/) // the in-memory descriptor still has it

    await reg.shutdown()

    const raw = JSON.parse(
      require("fs").readFileSync(persistPath, "utf8"),
    ) as { tunnels: Array<Record<string, unknown>> }
    expect(raw.tunnels).toHaveLength(1)
    expect(raw.tunnels[0]).not.toHaveProperty("url")
    expect((statSync(persistPath).mode & 0o777)).toBe(0o600)
  })

  // ── named provider + autostart ───────────────────────────────────────────────

  it("create with provider named requires hostname and tunnelId", async () => {
    const { reg } = makeRegistry(tmp)
    await expect(
      reg.create({ targetPort: 3040, provider: "named" }),
    ).rejects.toThrow(/requires both "hostname" and "tunnelId"/)
    await expect(
      reg.create({ targetPort: 3040, provider: "named", hostname: "h.example.com" }),
    ).rejects.toThrow(/requires both "hostname" and "tunnelId"/)
  })

  it("create named stores hostname/tunnelId/autostart on the descriptor", async () => {
    const { reg } = makeRegistry(tmp)
    const desc = await reg.create({
      targetPort: 3040,
      provider: "named",
      hostname: "acme-local.example.com",
      tunnelId: "acme",
      autostart: true,
    })

    expect(desc.provider).toBe("named")
    expect(desc.hostname).toBe("acme-local.example.com")
    expect(desc.tunnelId).toBe("acme")
    expect(desc.autostart).toBe(true)
    expect(desc.status).toBe("active")
  })

  it("refuses a second live tunnel on a hostname already served for another target", async () => {
    const { reg } = makeRegistry(tmp)
    const first = await reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1" })
    await expect(
      reg.create({ targetPort: 8788, provider: "named", hostname: "Hooks.Example.com", tunnelId: "t1" }),
    ).rejects.toThrow(new RegExp(`already served by active tunnel ${first.id}`))
    // same hostname, same target: a replica, allowed
    await expect(
      reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1" }),
    ).resolves.toMatchObject({ status: "active" })
    // a legacy descriptor without `access` is private: a private replica is not a conflict
    for (const entry of (reg as unknown as { tunnels: Map<string, { desc: TunnelDescriptor }> }).tunnels.values()) delete entry.desc.access
    await expect(
      reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1" }),
    ).resolves.toMatchObject({ status: "active" })
    // same hostname and target but another access mode: the guard would be skipped for part of the traffic
    await expect(
      reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1", public: true }),
    ).rejects.toThrow(/already served by active tunnel/)
  })

  it("ensureKeyed refuses to move a keyed tunnel onto a hostname another live tunnel owns, and leaves it untouched", async () => {
    const { reg } = makeRegistry(tmp)
    await reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1" })
    const keyed = await reg.ensureKeyed({ key: "k1", targetPort: 5000, provider: "named", hostname: "other.example.com", tunnelId: "t2" })
    await expect(
      reg.ensureKeyed({ key: "k1", targetPort: 5000, provider: "named", hostname: "hooks.example.com", tunnelId: "t2" }),
    ).rejects.toThrow(/already served by active tunnel/)
    expect(reg.get(keyed.id)).toMatchObject({ status: "active", hostname: "other.example.com", targetPort: 5000 })
  })

  it("restoreOnBoot does not take back a hostname another live tunnel owns for a different target", async () => {
    const { reg } = makeRegistry(tmp)
    const first = await reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1", autostart: true })
    await reg.stop(first.id)
    await reg.create({ targetPort: 8788, provider: "named", hostname: "hooks.example.com", tunnelId: "t1" })
    await reg.restoreOnBoot()
    expect(reg.get(first.id)).toMatchObject({ status: "error" })
    expect(reg.get(first.id)?.lastError).toMatch(/already served by active tunnel/)
  })

  it("restoreOnBoot with two conflicting autostart tunnels: the first starts, the second errors naming the first", async () => {
    const { reg } = makeRegistry(tmp)
    const a = await reg.create({ targetPort: 3040, provider: "named", hostname: "hooks.example.com", tunnelId: "t1", autostart: true, name: "webhooks" })
    await reg.stop(a.id)
    const b = await reg.create({ targetPort: 8788, provider: "named", hostname: "hooks.example.com", tunnelId: "t1", autostart: true, name: "legacy" })
    await reg.stop(b.id)
    await reg.restoreOnBoot()
    expect(reg.get(a.id)).toMatchObject({ status: "active" })
    expect(reg.get(b.id)).toMatchObject({ status: "error" })
    expect(reg.get(b.id)?.lastError).toMatch(/\("webhooks"\)/)
  })

  it("restoreOnBoot relaunches a ghosted autostart named tunnel", async () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_named",
            name: "acme",
            provider: "named",
            targetHost: "127.0.0.1",
            targetPort: 3040,
            publicUrl: "https://acme-local.example.com",
            status: "active",
            pid: 987_654_242,
            createdAt: "2026-01-01T00:00:00Z",
            autostart: true,
            hostname: "acme-local.example.com",
            tunnelId: "acme",
          },
        ],
      }),
    )

    const mock = makeMockProvider({ startUrl: "https://acme-local.example.com" })
    const { reg } = makeRegistry(tmp, mock)

    // Ghosted to stopped on load…
    expect(reg.get("tun_named")?.status).toBe("stopped")

    await reg.restoreOnBoot()

    expect(reg.get("tun_named")?.status).toBe("active")
    expect(reg.get("tun_named")?.publicUrl).toBe("https://acme-local.example.com")
    expect(mock.startCalled).toBe(1)
  })

  it("restoreOnBoot skips quick tunnels (would get a new URL)", async () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_quick_auto",
            provider: "quick",
            targetHost: "127.0.0.1",
            targetPort: 3000,
            publicUrl: "https://old.trycloudflare.com",
            status: "active",
            pid: 987_659_999,
            createdAt: "2026-01-01T00:00:00Z",
            autostart: true,
          },
        ],
      }),
    )

    const mock = makeMockProvider()
    const { reg } = makeRegistry(tmp, mock)

    await reg.restoreOnBoot()

    // Quick autostart is intentionally not relaunched.
    expect(reg.get("tun_quick_auto")?.status).toBe("stopped")
    expect(mock.startCalled).toBe(0)
  })

  it("restoreOnBoot leaves explicitly opted-out (autostart:false) tunnels stopped", async () => {
    const persistPath = join(tmp, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        tunnels: [
          {
            id: "tun_no_auto",
            provider: "named",
            targetHost: "127.0.0.1",
            targetPort: 3040,
            publicUrl: "https://h.example.com",
            status: "active",
            pid: 1,
            createdAt: "2026-01-01T00:00:00Z",
            hostname: "h.example.com",
            tunnelId: "h",
            autostart: false,
          },
        ],
      }),
    )

    const mock = makeMockProvider()
    const { reg } = makeRegistry(tmp, mock)

    await reg.restoreOnBoot()

    expect(reg.get("tun_no_auto")?.status).toBe("stopped")
    expect(mock.startCalled).toBe(0)
  })

  // ── access guard (private by default) ───────────────────────────────────

  it("create is private by default: access, expiresAt and a token-bearing url", async () => {
    const mock = makeMockProvider({ startUrl: "https://abc.trycloudflare.com" })
    const { reg } = makeRegistry(tmp, mock)

    const desc = await reg.create({ targetPort: 4000 })

    // publicUrl stays exactly what the provider returned — existing callers
    // that only care about the host are unaffected by the guard's existence.
    expect(desc.publicUrl).toBe("https://abc.trycloudflare.com")
    expect(desc.access).toBe("private")
    expect(desc.expiresAt).toBeTruthy()
    expect(desc.url).toMatch(/^https:\/\/abc\.trycloudflare\.com\/\?t=.+/)
    expect(desc.warning).toBeUndefined()
  })

  it("create with public:true skips the guard and carries a warning", async () => {
    const mock = makeMockProvider({ startUrl: "https://abc.trycloudflare.com" })
    const { reg } = makeRegistry(tmp, mock)

    const desc = await reg.create({ targetPort: 4000, public: true })

    expect(desc.access).toBe("public")
    expect(desc.url).toBe("https://abc.trycloudflare.com")
    expect(desc.expiresAt).toBeUndefined()
    expect(desc.warning).toMatch(/guard is OFF/)
  })

  it("create honors an explicit ttl", async () => {
    const mock = makeMockProvider()
    const { reg } = makeRegistry(tmp, mock)

    const desc = await reg.create({ targetPort: 4000, ttl: "1h" })

    expect(desc.ttl).toBe("1h")
    const expiresInMs = new Date(desc.expiresAt!).getTime() - Date.now()
    expect(expiresInMs).toBeGreaterThan(55 * 60_000)
    expect(expiresInMs).toBeLessThanOrEqual(60 * 60_000)
  })

  it("revoke rotates the token and keeps the tunnel active", async () => {
    const mock = makeMockProvider({ startUrl: "https://abc.trycloudflare.com" })
    const { reg } = makeRegistry(tmp, mock)
    const created = await reg.create({ targetPort: 4000 })

    const revoked = reg.revoke(created.id)

    expect(revoked.url).not.toBe(created.url)
    expect(revoked.status).toBe("active")
    expect(reg.get(created.id)?.url).toBe(revoked.url)
  })

  it("revoke throws for a public tunnel (nothing to revoke)", async () => {
    const { reg } = makeRegistry(tmp)
    const created = await reg.create({ targetPort: 4000, public: true })

    expect(() => reg.revoke(created.id)).toThrow(/no access guard/)
  })

  it("revoke throws for an unknown tunnel", async () => {
    const { reg } = makeRegistry(tmp)
    expect(() => reg.revoke("no-such-id")).toThrow(/no tunnel/)
  })

  it("stop tears down the guard (a later revoke fails)", async () => {
    const { reg } = makeRegistry(tmp)
    const created = await reg.create({ targetPort: 4000 })

    await reg.stop(created.id)

    expect(() => reg.revoke(created.id)).toThrow()
  })
})

// ── credsForDescriptor: named-tunnel credentialsFile shadowing ────────────────

/** Test subclass exposing the protected creds merge for direct assertion. */
class CredsProbeRegistry extends TunnelRegistry {
  async probe(desc: TunnelDescriptor): Promise<Record<string, string>> {
    return this.credsForDescriptor(desc)
  }
}

function namedDesc(
  overrides: Partial<TunnelDescriptor>,
): TunnelDescriptor {
  return {
    id: "tun_x",
    provider: "cloudflare-named",
    targetHost: "127.0.0.1",
    targetPort: 18790,
    publicUrl: "",
    status: "starting",
    pid: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

describe("TunnelRegistry.credsForDescriptor — named credentialsFile", () => {
  // Provider-level default captured at setup_tunnel_provider time (e.g. a
  // different service's named tunnel — the postiz-vs-agentproto trap).
  const stored = {
    hostname: "postiz.example.com",
    tunnelId: "STORED-ID",
    credentialsFile: "/creds/STORED-ID.json",
  }
  const reg = new CredsProbeRegistry({
    readCreds: async () => stored,
  })

  it("drops the stored credentialsFile when the descriptor targets a different tunnelId with no explicit creds", async () => {
    const creds = await reg.probe(
      namedDesc({ hostname: "other.example.com", tunnelId: "OTHER-ID" }),
    )
    expect(creds.tunnelId).toBe("OTHER-ID")
    // → provider falls back to ~/.cloudflared/OTHER-ID.json
    expect(creds.credentialsFile).toBeUndefined()
  })

  it("keeps the stored credentialsFile when the descriptor targets the same tunnelId (single-tunnel BYO)", async () => {
    const creds = await reg.probe(namedDesc({ tunnelId: "STORED-ID" }))
    expect(creds.tunnelId).toBe("STORED-ID")
    expect(creds.credentialsFile).toBe("/creds/STORED-ID.json")
  })

  it("honors an explicit descriptor credentialsFile even on a different tunnelId", async () => {
    const creds = await reg.probe(
      namedDesc({
        tunnelId: "OTHER-ID",
        credentialsFile: "/creds/OTHER-ID.json",
      }),
    )
    expect(creds.tunnelId).toBe("OTHER-ID")
    expect(creds.credentialsFile).toBe("/creds/OTHER-ID.json")
  })
})

describe("TunnelRegistry: a URL that is not answering yet", () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tunnel-reg-test-"))
  })
  afterEach(async () => {
    await Promise.allSettled(liveRegistries.splice(0).map(r => r.shutdown()))
    rmSync(tmp, { recursive: true, force: true })
  })

  async function createUnanswered() {
    let report: ProviderStartOptions["onHealth"]
    let guardPort = 0
    const mock = makeMockProvider()
    mock.start = async opts => {
      report = opts.onHealth
      guardPort = opts.target.port
      return { publicUrl: "https://slow.trycloudflare.com", pid: 12345, unanswered: true }
    }
    const { reg } = makeRegistry(tmp, mock)
    const desc = await reg.create({ targetPort: 4000 })
    const answer = (state: "active" | "error", reason?: string) =>
      report!({ state, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) })
    const guardAnswers = () =>
      fetch(`http://127.0.0.1:${guardPort}/`).then(() => true, () => false)
    return { reg, desc, answer, guardAnswers }
  }

  it("stays starting until the provider reports it answers", async () => {
    const { reg, desc, answer } = await createUnanswered()
    expect(desc.status).toBe("starting")
    expect(desc.publicUrl).toBe("https://slow.trycloudflare.com")

    answer("active")

    expect(reg.get(desc.id)?.status).toBe("active")
  })

  it("turns to error, and closes the link guard, when the provider gives up", async () => {
    const { reg, desc, answer, guardAnswers } = await createUnanswered()
    expect(await guardAnswers()).toBe(true)

    answer("error", "never answered publicly")

    expect(reg.get(desc.id)).toMatchObject({ status: "error", lastError: "never answered publicly" })
    await vi.waitFor(async () => expect(await guardAnswers()).toBe(false))
  })
})
