import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs"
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
const HOSTNAME = "daemon.example.test"

class FakeProc implements SupervisedProcess {
  readonly pid = 987_654_242
  private cbs: Array<(c: number | null, s: NodeJS.Signals | null) => void> = []
  kill(signal?: NodeJS.Signals): void {
    this.cbs.forEach(cb => cb(null, signal ?? "SIGTERM"))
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

let dir: string
let tokenFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cloudflare-token-"))
  tokenFile = join(dir, "connector.token")
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const fields = () => ({ hostname: HOSTNAME, connectorTokenFile: tokenFile })

describe("cloudflare-token setup", () => {
  it("only the owner's operator proof can configure it and stores only hostname + file path", async () => {
    for (const proof of [session, anonymous]) {
      const denied = await as(proof, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home: dir }),
      )
      expect(denied.ok).toBe(false)
      expect(denied.hint).toMatch(/operator_proof_required/)
      expect(await makeTunnelCredsStore(dir).read(CLOUDFLARE_TOKEN_SLUG)).toBeNull()
    }

    const ok = await as(operator, () =>
      setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home: dir }),
    )
    expect(ok.ok).toBe(true)
    const stored = await makeTunnelCredsStore(dir).read(CLOUDFLARE_TOKEN_SLUG)
    expect(stored).toEqual({ hostname: HOSTNAME, connectorTokenFile: tokenFile })
    const credsFile = join(dir, "tunnel-creds", `${CLOUDFLARE_TOKEN_SLUG}.json`)
    expect(readFileSync(credsFile, "utf8")).not.toContain(TOKEN)
  })

  it("refuses a token file that is not a 0600 regular file owned by the user, and never echoes the token", async () => {
    const cases: Array<() => void> = [
      () => chmodSync(tokenFile, 0o644),
      () => writeFileSync(tokenFile, "", { mode: 0o600 }),
      () => {
        const target = join(dir, "real-token")
        writeFileSync(target, TOKEN, { mode: 0o600 })
        rmSync(tokenFile)
        symlinkSync(target, tokenFile)
      },
    ]
    for (const breakFile of cases) {
      tokenFile = join(dir, "connector.token")
      writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
      breakFile()
      const res = await as(operator, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, fields(), { home: dir }),
      )
      expect(res.ok).toBe(false)
      expect(JSON.stringify(res)).not.toContain(TOKEN)
      expect(await makeTunnelCredsStore(dir).read(CLOUDFLARE_TOKEN_SLUG)).toBeNull()
    }
  })

  it("refuses a malformed hostname or a relative token path", async () => {
    for (const bad of [
      { hostname: "not a host", connectorTokenFile: tokenFile },
      { hostname: HOSTNAME, connectorTokenFile: "relative/token" },
    ]) {
      const res = await as(operator, () =>
        setupTunnelProvider(CLOUDFLARE_TOKEN_SLUG, bad, { home: dir }),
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

  it("start reads the file and passes the token only via TUNNEL_TOKEN, never argv", async () => {
    const requests: SpawnRequest[] = []
    const provider = cloudflareTokenTunnelProvider(creds(), {
      spawner: req => {
        requests.push(req)
        return new FakeProc()
      },
      probeFetch: async () => new Response("ok", { status: 200 }),
      publicDns: false,
      healthIntervalMs: 0,
    })
    const res = await provider.start({
      target: { host: "127.0.0.1", port: 18991 },
      workspace: dir,
      tunnel: { key: "k", hostnames: [HOSTNAME] },
    })
    expect(res).toMatchObject({ publicUrl: `https://${HOSTNAME}`, hostnames: [HOSTNAME] })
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
        workspace: dir,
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
        workspace: dir,
        tunnel: { key: "k", hostnames: ["other.example.test"] },
      }),
    ).rejects.toThrow(/does not match the hostname configured/)
  })
})
