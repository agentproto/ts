import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cloudflareTokenTunnelProvider,
  CLOUDFLARE_TOKEN_SLUG,
  type CloudflareTokenCreds,
} from "../cloudflare-token.js"
import type { ProcessSpawner, SpawnRequest, SupervisedProcess } from "../process-supervisor.js"
import { runWithProof } from "../../operator-proof/context.js"
import type { CallerProof } from "../../operator-proof/caller.js"
import { makeTunnelCredsStore, setupTunnelProvider } from "../../tunnels/adapters.js"

const TOKEN = "connector-token-secret-0123456789abcdef"
const TOKEN2 = "connector-token-rotated-fedcba9876543210"
const HOSTNAME = "daemon.example.test"

class FakeProc implements SupervisedProcess {
  readonly pid: number
  private cbs: Array<(c: number | null, s: NodeJS.Signals | null) => void> = []
  constructor(pid = 987_654_242) {
    this.pid = pid
  }
  emitExit(code: number | null = 1, signal: NodeJS.Signals | null = null): void {
    this.cbs.forEach(cb => cb(code, signal))
  }
  kill(signal?: NodeJS.Signals): void {
    this.emitExit(null, signal ?? "SIGTERM")
  }
  onExit(cb: (c: number | null, s: NodeJS.Signals | null) => void): void {
    this.cbs.push(cb)
  }
}

function as<T>(proof: CallerProof, fn: () => Promise<T>): Promise<T> {
  return runWithProof({ current: () => proof }, fn)
}

const operator: CallerProof = { kind: "operator" }
const session: CallerProof = { kind: "session", sessionId: "sess_test" }
const anonymous: CallerProof = { kind: "anonymous" }

let home: string
let tokenFile: string
let prevHome: string | undefined

function reset() {
  try {
    chmodSync(home, 0o700)
  } catch {
    /* noop */
  }
  for (const f of [tokenFile, join(home, "hard.link"), join(home, "real.token")]) rmSync(f, { force: true })
  rmSync(join(home, "tunnel-creds"), { recursive: true, force: true })
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
  chmodSync(tokenFile, 0o600)
  process.env.AGENTPROTO_HOME = home
}

beforeEach(() => {
  prevHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "cloudflare-token-"))
  tokenFile = join(home, "connector.token")
  reset()
})
afterEach(() => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

const fields = () => ({ hostname: HOSTNAME, connectorTokenFile: tokenFile })

describe("cloudflare-token setup", () => {
  it("refuses a protected file in the home as connectorTokenFile", async () => {
    const config = join(home, "config.json")
    const secret = '{"serve":{"token":"not-a-connector-token"}}'
    writeFileSync(config, secret, { mode: 0o600 })
    chmodSync(config, 0o600)
    const result = await as(operator, () =>
      setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, { hostname: HOSTNAME, connectorTokenFile: config }, { home }),
    )
    expect(result.ok).toBe(false)
    expect(result.hint).toMatch(/no tool reads or copies it/)
    expect(result.hint).not.toContain("not-a-connector-token")
    expect(await makeTunnelCredsStore(home).read(CLOUDFLARE_TOKEN_SLUG)).toBeNull()
  })

  it("only the owner's operator proof can configure it and stores only hostname + file path", async () => {
    for (const proof of [session, anonymous]) {
      const denied = await as(proof, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home }),
      )
      expect(denied.ok).toBe(false)
      expect(denied.hint).toMatch(/operator_proof_required/)
      expect(await makeTunnelCredsStore(home).read(CLOUDFLARE_TOKEN_SLUG)).toBeNull()
    }

    const ok = await as(operator, () =>
      setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home }),
    )
    expect(ok.ok).toBe(true)
    const stored = await makeTunnelCredsStore(home).read(CLOUDFLARE_TOKEN_SLUG)
    expect(stored).toEqual({ hostname: HOSTNAME, connectorTokenFile: tokenFile })
    const credsFile = join(home, "tunnel-creds", `${CLOUDFLARE_TOKEN_SLUG}.json`)
    expect(readFileSync(credsFile, "utf8")).not.toContain(TOKEN)
  })

  it("validates the token file on setup: regular, owner-only, exactly 0600, single link, real agentproto home", async () => {
    const attempts: Array<[string, () => void]> = [
      ["mode 0644", () => chmodSync(tokenFile, 0o644)],
      ["mode 4600", () => chmodSync(tokenFile, 0o4600)],
      ["hard link", () => linkSync(tokenFile, join(home, "hard.link"))],
      ["empty file", () => writeFileSync(tokenFile, "", { mode: 0o600 })],
      [
        "symlinked file",
        () => {
          const real = join(home, "real.token")
          writeFileSync(real, `${TOKEN}\n`, { mode: 0o600 })
          rmSync(tokenFile)
          symlinkSync(real, tokenFile)
        },
      ],
      ["group-writable home", () => chmodSync(home, 0o777)],
    ]
    for (const [name, breakIt] of attempts) {
      reset()
      breakIt()
      const res = await as(operator, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home }),
      )
      expect(res.ok, name).toBe(false)
      expect(JSON.stringify(res), name).not.toContain(TOKEN)
      expect(await makeTunnelCredsStore(home).read(CLOUDFLARE_TOKEN_SLUG), name).toBeNull()
    }
  })

  it("refuses a symlinked agentproto home directory and a file outside the agentproto home", async () => {
    const parent = mkdtempSync(join(tmpdir(), "cloudflare-token-parent-"))
    try {
      const realHome = join(parent, "real-home")
      mkdirSync(realHome, { mode: 0o700 })
      const linkedHome = join(parent, "linked-home")
      symlinkSync(realHome, linkedHome)
      const realToken = join(realHome, "connector.token")
      writeFileSync(realToken, `${TOKEN}\n`, { mode: 0o600 })
      process.env.AGENTPROTO_HOME = linkedHome
      const viaLink = await as(operator, () =>
        setupTunnelProvider(
          CLOUDFLARE_TOKEN_SLUG,
          { hostname: HOSTNAME, connectorTokenFile: join(linkedHome, "connector.token") },
          { home: realHome },
        ),
      )
      expect(viaLink.ok).toBe(false)
      expect(viaLink.hint).toMatch(/symlink|real directory/)
    } finally {
      process.env.AGENTPROTO_HOME = home
      rmSync(parent, { recursive: true, force: true })
    }

    const other = mkdtempSync(join(tmpdir(), "cloudflare-token-other-"))
    try {
      const otherToken = join(other, "connector.token")
      writeFileSync(otherToken, `${TOKEN}\n`, { mode: 0o600 })
      const res = await as(operator, () =>
        setupTunnelProvider(
          CLOUDFLARE_TOKEN_SLUG,
          { hostname: HOSTNAME, connectorTokenFile: otherToken },
          { home },
        ),
      )
      expect(res.ok).toBe(false)
      expect(res.hint).toMatch(/directly in the agentproto home/)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it("refuses a malformed hostname (blank, IP, relative token path)", async () => {
    for (const bad of [
      { hostname: "not a host", connectorTokenFile: tokenFile },
      { hostname: "127.0.0.1", connectorTokenFile: tokenFile },
      { hostname: "   ", connectorTokenFile: tokenFile },
      { hostname: HOSTNAME, connectorTokenFile: "relative/token" },
    ]) {
      reset()
      const res = await as(operator, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, bad, { home }),
      )
      expect(res.ok).toBe(false)
    }
  })
})

describe("cloudflare-token provider", () => {
  const creds = (): CloudflareTokenCreds => ({ hostname: HOSTNAME, connectorTokenFile: tokenFile })

  it("check() is true only with cloudflared and a safe token file", async () => {
    const deps = { checkBinary: async () => true, publicDns: false as const }
    expect(await cloudflareTokenTunnelProvider(creds(), deps).check()).toBe(true)
    chmodSync(tokenFile, 0o644)
    expect(await cloudflareTokenTunnelProvider(creds(), deps).check()).toBe(false)
  })

  it("check() does not block on a FIFO token file (O_NONBLOCK)", async () => {
    if (process.platform === "win32") return
    const fifo = join(home, "connector.fifo")
    execFileSync("mkfifo", [fifo])
    chmodSync(fifo, 0o600)
    const started = Date.now()
    const res = await Promise.race([
      cloudflareTokenTunnelProvider(
        { hostname: HOSTNAME, connectorTokenFile: fifo },
        { checkBinary: async () => true, publicDns: false },
      ).check(),
      new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 1500)),
    ])
    expect(res).toBe(false)
    expect(Date.now() - started).toBeLessThan(1200)
  })

  it("start reads the file and passes the token only via TUNNEL_TOKEN, never argv", async () => {
    const requests: SpawnRequest[] = []
    const spawned: number[] = []
    const provider = cloudflareTokenTunnelProvider(creds(), {
      spawner: req => {
        requests.push(req)
        return new FakeProc(900001)
      },
      probeFetch: async () => new Response("ok", { status: 200 }),
      publicDns: false,
      healthIntervalMs: 0,
    })
    const res = await provider.start({
      target: { host: "127.0.0.1", port: 18991 },
      workspace: home,
      tunnel: { key: "k", hostnames: [HOSTNAME] },
      onSpawnPid: pid => spawned.push(pid),
    })
    expect(res).toMatchObject({ publicUrl: `https://${HOSTNAME}`, hostnames: [HOSTNAME] })
    expect(spawned).toEqual([900001])
    expect(requests[0]!.args).toEqual(["tunnel", "--no-autoupdate", "run"])
    expect(requests[0]!.env).toEqual({ TUNNEL_TOKEN: TOKEN })
    expect(requests[0]!.args.join(" ")).not.toContain(TOKEN)
    await provider.stop()
  })

  it("start re-validates the token file and refuses a widened or missing file", async () => {
    const spawner: ProcessSpawner = () => {
      throw new Error("must not spawn")
    }
    const provider = cloudflareTokenTunnelProvider(creds(), {
      spawner,
      publicDns: false,
      healthIntervalMs: 0,
    })
    chmodSync(tokenFile, 0o644)
    await expect(
      provider.start({
        target: { host: "127.0.0.1", port: 18991 },
        workspace: home,
        tunnel: { key: "k", hostnames: [HOSTNAME] },
      }),
    ).rejects.toThrow(/connectorTokenFile is invalid \(mode must be 0600\)/)
  })

  it("refuses a tunnel hostname that differs from the configured hostname", async () => {
    const provider = cloudflareTokenTunnelProvider(creds(), {
      spawner: () => new FakeProc(),
      publicDns: false,
      healthIntervalMs: 0,
    })
    await expect(
      provider.start({
        target: { host: "127.0.0.1", port: 18991 },
        workspace: home,
        tunnel: { key: "k", hostnames: ["other.example.test"] },
      }),
    ).rejects.toThrow(/does not match the hostname configured/)
  })

  it("re-reads the token file on a crash respawn (never reuses the in-memory token)", async () => {
    const requests: SpawnRequest[] = []
    const procs: FakeProc[] = []
    const spawned: number[] = []
    let restart: (() => void) | null = null
    const pids = [900001, 900002]
    const provider = cloudflareTokenTunnelProvider(creds(), {
      spawner: req => {
        requests.push(req)
        const p = new FakeProc(pids[procs.length]!)
        procs.push(p)
        return p
      },
      probeFetch: async () => new Response("ok", { status: 200 }),
      publicDns: false,
      healthIntervalMs: 0,
      supervisor: {
        initialBackoffMs: 0,
        setTimer: fn => {
          restart = fn
          return () => {}
        },
      },
    })
    await provider.start({
      target: { host: "127.0.0.1", port: 18991 },
      workspace: home,
      tunnel: { key: "k", hostnames: [HOSTNAME] },
      onSpawnPid: pid => spawned.push(pid),
    })
    expect(requests[0]!.env).toEqual({ TUNNEL_TOKEN: TOKEN })
    // Crash the connector, rotate the token file, then let the supervisor respawn.
    procs[0]!.emitExit(1, null)
    writeFileSync(tokenFile, `${TOKEN2}\n`, { mode: 0o600 })
    chmodSync(tokenFile, 0o600)
    expect(restart).not.toBeNull()
    restart!()
    expect(requests).toHaveLength(2)
    expect(requests[1]!.env).toEqual({ TUNNEL_TOKEN: TOKEN2 })
    expect(requests[1]!.args.join(" ")).not.toContain(TOKEN2)
    expect(spawned).toEqual([900001, 900002])
    await provider.stop()
  })

  it("runs cloudflared with a closed environment (no daemon secrets inherited)", async () => {
    if (process.platform === "win32") return
    const binDir = mkdtempSync(join(tmpdir(), "cf-bin-"))
    const out = join(binDir, "env.txt")
    const script = join(binDir, "cloudflared")
    writeFileSync(
      script,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "cloudflared test"; exit 0; fi\nenv > "${out}"\nexit 0\n`,
      { mode: 0o755 },
    )
    chmodSync(script, 0o755)
    const oldPath = process.env.PATH
    process.env.PATH = `${binDir}:${oldPath ?? ""}`
    process.env.AGENTPROTO_SECRET_CANARY = "should-not-leak"
    const workspace = mkdtempSync(join(tmpdir(), "cf-ws-"))
    const provider = cloudflareTokenTunnelProvider(creds(), {
      probeFetch: async () => new Response("ok", { status: 200 }),
      publicDns: false,
      healthIntervalMs: 0,
      supervisor: { maxRestarts: 0 },
    })
    try {
      await provider.start({
        target: { host: "127.0.0.1", port: 18991 },
        workspace,
        tunnel: { key: "k", hostnames: [HOSTNAME] },
      })
      let text = ""
      for (let i = 0; i < 40; i++) {
        if (existsSync(out)) {
          text = readFileSync(out, "utf8")
          if (text.includes("TUNNEL_TOKEN")) break
        }
        await new Promise(r => setTimeout(r, 50))
      }
      expect(text).toContain(`TUNNEL_TOKEN=${TOKEN}`)
      expect(text).not.toContain("AGENTPROTO_SECRET_CANARY")
      expect(text).not.toContain("should-not-leak")
    } finally {
      await provider.stop().catch(() => {})
      process.env.PATH = oldPath
      delete process.env.AGENTPROTO_SECRET_CANARY
      rmSync(binDir, { recursive: true, force: true })
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
