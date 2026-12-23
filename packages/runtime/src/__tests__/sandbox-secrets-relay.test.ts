/**
 * Blind vault secrets for sandbox sessions through the host relay. The broker proxy is a
 * loopback stub that swaps the fake token for a canary "real value" on the way to a test
 * server; the box side must never see the canary.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type Server } from "node:http"
import { createServer as createNetServer, type Server as NetServer, connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SandboxRelay, isSecureProxyUrl, parseLoopbackProxy } from "../secrets/sandbox-relay/relay.js"
import {
  boxBlindEnv,
  installSandboxRelay,
  installSandboxRelayFromEnv,
  openBlindBoxSecrets,
  stopSandboxRelay,
  currentSandboxRelay,
  openBoxSecretSession,
  sandboxSecretsGate,
} from "../secrets/sandbox-relay/session.js"
import { hasSecretSession, releaseSecretSession, type SecretSessionProvider } from "../secret-session.js"

const FAKE = "sk_test_FAKEFAKEFAKEFAKEFAKE"
const CANARY = "REAL-VALUE-CANARY-9c41e7b2"
const FLAGS = { AGENTPROTO_SECRETS_SANDBOX_RELAY: "1", AGENTPROTO_SECRETS_AGENT_LANE: "1" }

let dir: string
let target: Server
let targetSeen: string[]
let broker: NetServer
let brokerPort: number
let relay: SandboxRelay
let relayPort: number
let closeRelay: () => Promise<void>
let revoked: string[]
let logs: string[]

const listenPort = (s: Server | NetServer): Promise<number> =>
  new Promise(r => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "relay-test-"))
  targetSeen = []
  target = createServer((req, res) => {
    targetSeen.push(String(req.headers.authorization))
    res.end("ok")
  })
  const targetPort = await listenPort(target)
  // Stub broker proxy: needs the right session credentials, then rewrites the fake into the canary.
  broker = createNetServer(sock => {
    let head = ""
    sock.on("data", function onData(chunk) {
      head += chunk.toString("latin1")
      if (!head.includes("\r\n\r\n")) return
      sock.off("data", onData)
      if (!head.includes(`Basic ${Buffer.from("session:brk_1").toString("base64")}`)) {
        sock.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
        return
      }
      const up = connect(targetPort, "127.0.0.1")
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      sock.on("data", d => up.write(d.toString("latin1").replaceAll(FAKE, CANARY)))
      up.pipe(sock)
      sock.on("close", () => up.destroy())
      up.on("error", () => sock.destroy())
    })
    sock.on("error", () => undefined)
  })
  brokerPort = await listenPort(broker)
  relay = new SandboxRelay()
  const l = await relay.listen("127.0.0.1", 0)
  relayPort = l.port
  closeRelay = l.close
  installSandboxRelay(relay, `http://127.0.0.1:${relayPort}`)
  revoked = []
  logs = []
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.join(" ")))
})

afterEach(async () => {
  vi.restoreAllMocks()
  installSandboxRelay(undefined)
  await stopSandboxRelay()
  await closeRelay()
  broker.close()
  target.closeAllConnections()
  target.close()
  await rm(dir, { recursive: true, force: true })
})

async function provider(): Promise<SecretSessionProvider> {
  const ca = join(dir, "ca.pem")
  await writeFile(ca, "-----BEGIN CERTIFICATE-----\nPUBLIC\n-----END CERTIFICATE-----\n")
  return async () => ({
    env: {
      STRIPE_KEY: FAKE,
      HTTPS_PROXY: `http://session:brk_1@127.0.0.1:${brokerPort}`,
      https_proxy: `http://session:brk_1@127.0.0.1:${brokerPort}`,
      SSL_CERT_FILE: ca,
    },
    revoke: async () => void revoked.push("broker"),
  })
}

/** What a box client does: CONNECT through the relay, then send a request carrying the fake. */
function viaRelay(proxyAuth: string | undefined, targetPort: number): Promise<{ status: number; body?: string }> {
  return new Promise(resolve => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: relayPort,
      method: "CONNECT",
      path: `127.0.0.1:${targetPort}`,
      headers: proxyAuth ? { "proxy-authorization": proxyAuth } : {},
    })
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) return resolve({ status: res.statusCode ?? 0 })
      let body = ""
      socket.on("data", d => (body += d.toString()))
      socket.on("close", () => resolve({ status: 200, body }))
      socket.write(`GET / HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${FAKE}\r\nConnection: close\r\n\r\n`)
    })
    req.on("error", () => resolve({ status: 0 }))
    req.end()
  })
}

const basic = (u: string, p: string): string => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`
const creds = (proxyUrl: string): { user: string; pass: string } => {
  const u = new URL(proxyUrl)
  return { user: decodeURIComponent(u.username), pass: u.password }
}

describe("sandbox relay", () => {
  it("injects the real value at the broker while the box only ever holds the fake", async () => {
    const opened = await openBoxSecretSession({
      provider: await provider(),
      request: { sessionId: "sess_box1", allow: ["STRIPE_KEY"] },
      boxSessionId: "sess_box1",
    })
    const { user, pass } = creds(opened.box.env.HTTPS_PROXY!)
    const res = await viaRelay(basic(user, pass), (target.address() as { port: number }).port)
    expect(res.status).toBe(200)
    expect(res.body).toContain("200 OK")
    expect(targetSeen).toEqual([`Bearer ${CANARY}`])

    const boxVisible = JSON.stringify({ box: opened.box, res, logs, user, pass: "" })
    expect(boxVisible).not.toContain(CANARY)
    expect(JSON.stringify(logs)).not.toContain(pass)
    expect(opened.box.env.STRIPE_KEY).toBe(FAKE)
    // The broker proxy address and its credentials never reach the box.
    expect(JSON.stringify(opened.box)).not.toContain(String(brokerPort))
    expect(JSON.stringify(opened.box)).not.toContain("brk_1")
    expect(opened.box.env.HTTPS_PROXY).toContain(`127.0.0.1:${relayPort}`)
    expect(opened.box.env.SSL_CERT_FILE).toBeUndefined()
    expect(opened.box.caPem).toContain("PUBLIC")
  })

  it("requires a token bound to the session", async () => {
    const opened = await openBoxSecretSession({
      provider: await provider(),
      request: { sessionId: "sess_box1", allow: [] },
      boxSessionId: "sess_box1",
    })
    const { user, pass } = creds(opened.box.env.HTTPS_PROXY!)
    const port = (target.address() as { port: number }).port
    expect((await viaRelay(undefined, port)).status).toBe(407)
    expect((await viaRelay(basic(user, "wrong-token"), port)).status).toBe(407)
    // A valid token presented under another session's id is refused.
    expect((await viaRelay(basic("sess_other", pass), port)).status).toBe(407)
    expect(targetSeen).toEqual([])
  })

  it("refuses a revoked token and revokes the broker session", async () => {
    const opened = await openBoxSecretSession({
      provider: await provider(),
      request: { sessionId: "sess_box1", allow: [] },
      boxSessionId: "sess_box1",
    })
    const { user, pass } = creds(opened.box.env.HTTPS_PROXY!)
    expect(relay.size()).toBe(1)
    await opened.revoke()
    expect(revoked).toEqual(["broker"])
    expect(relay.size()).toBe(0)
    expect((await viaRelay(basic(user, pass), (target.address() as { port: number }).port)).status).toBe(407)
  })

  it("refuses an expired token", async () => {
    let now = 1_000
    const r = new SandboxRelay({ now: () => now })
    const reg = r.register("sess_x", `http://s:p@127.0.0.1:${brokerPort}`, 10)!
    expect(r.authenticate(basic("sess_x", reg.token))).toBeDefined()
    now += 11
    expect(r.authenticate(basic("sess_x", reg.token))).toBeUndefined()
  })

  it("refuses a non-loopback broker proxy and revokes the half-open session", async () => {
    expect(parseLoopbackProxy("http://10.0.0.5:8080")).toBeUndefined()
    const bad: SecretSessionProvider = async () => ({
      env: { HTTPS_PROXY: "http://10.0.0.5:8080", SSL_CERT_FILE: join(dir, "ca.pem") },
      revoke: async () => void revoked.push("broker"),
    })
    await expect(
      openBoxSecretSession({ provider: bad, request: { sessionId: "s", allow: [] }, boxSessionId: "s" }),
    ).rejects.toThrow()
    expect(revoked).toEqual(["broker"])
  })

  it("only accepts https or loopback relay URLs", () => {
    expect(isSecureProxyUrl("https://relay.example:443")).toBe(true)
    expect(isSecureProxyUrl("http://127.0.0.1:9")).toBe(true)
    expect(isSecureProxyUrl("http://relay.example:9")).toBe(false)
  })
})

describe("sandbox secrets gate", () => {
  it("keeps the old refusal unless the relay flag, the agent lane flag and a relay are all present", () => {
    expect(sandboxSecretsGate(FLAGS)).toEqual({ ok: true })
    expect(sandboxSecretsGate({})).toMatchObject({ ok: false, code: "secrets_unsupported_target" })
    expect(sandboxSecretsGate({ AGENTPROTO_SECRETS_SANDBOX_RELAY: "1" })).toMatchObject({ ok: false })
    expect(sandboxSecretsGate({ AGENTPROTO_SECRETS_AGENT_LANE: "1" })).toMatchObject({ ok: false })
    installSandboxRelay(undefined)
    expect(sandboxSecretsGate(FLAGS)).toMatchObject({ ok: false, code: "secrets_unsupported_target" })
  })

  it("starts the listener only with both flags and a secure box-facing URL", async () => {
    installSandboxRelay(undefined)
    await installSandboxRelayFromEnv({})
    await installSandboxRelayFromEnv({ ...FLAGS })
    await installSandboxRelayFromEnv({ ...FLAGS, AGENTPROTO_SECRETS_SANDBOX_RELAY_URL: "http://relay.example:9" })
    expect(currentSandboxRelay()).toBeUndefined()
    await installSandboxRelayFromEnv({ ...FLAGS, AGENTPROTO_SECRETS_SANDBOX_RELAY_URL: "https://relay.example:443" })
    expect(sandboxSecretsGate(FLAGS)).toEqual({ ok: true })
    expect(currentSandboxRelay()).toBeDefined()
  })
})

describe("spawn-side lifecycle", () => {
  it("revokes the relay token and the broker session when the session's grant is released", async () => {
    const opened = await openBlindBoxSecrets(await provider(), { allow: ["STRIPE_KEY"] }, undefined, "sess_life")
    expect(opened).toMatchObject({ ok: true })
    expect(hasSecretSession("sess_life")).toBe(true)
    expect(relay.size()).toBe(1)
    await releaseSecretSession("sess_life")
    expect(relay.size()).toBe(0)
    expect(revoked).toEqual(["broker"])
  })

  it("revokes a half-opened session when the relay refuses it, and names no broker text", async () => {
    const bad: SecretSessionProvider = async () => ({
      env: { HTTPS_PROXY: "http://10.0.0.5:8080", SSL_CERT_FILE: join(dir, "nope.pem") },
      revoke: async () => void revoked.push("broker"),
    })
    const res = await openBlindBoxSecrets(bad, { allow: [] }, undefined, "sess_bad")
    expect(res).toMatchObject({ ok: false })
    expect(revoked).toEqual(["broker"])
    expect(hasSecretSession("sess_bad")).toBe(false)
  })
})

describe("box side env", () => {
  it("drops execution-redirecting names and points CA variables at a private copy", async () => {
    const env = await boxBlindEnv(
      { env: { STRIPE_KEY: FAKE, PATH: "/evil", NODE_OPTIONS: "--require x", AGENTPROTO_TOKEN: "t", HTTPS_PROXY: "http://p" }, caPem: "PEM" },
      "sess_box1",
    )
    expect(env.STRIPE_KEY).toBe(FAKE)
    expect(env.HTTPS_PROXY).toBe("http://p")
    expect(env.PATH).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.AGENTPROTO_TOKEN).toBeUndefined()
    expect(env.SSL_CERT_FILE).toMatch(/sess_box1\.pem$/)
    expect(await boxBlindEnv(undefined, "s")).toEqual({})
  })

  it("appends the broker CA to the box's own bundle so other TLS hops keep verifying", async () => {
    const sys = join(dir, "system.pem")
    await writeFile(sys, "SYSTEM-ROOTS\n")
    const env = await boxBlindEnv({ env: {}, caPem: "BROKER-CA" }, "sess_ca", [join(dir, "missing.pem"), sys])
    const { readFile } = await import("node:fs/promises")
    expect(await readFile(env.SSL_CERT_FILE!, "utf8")).toBe("SYSTEM-ROOTS\nBROKER-CA")
  })
})
