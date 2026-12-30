/**
 * Inside an E2B sandbox `app serve` says how the app is reached from outside:
 * the public `e2b.app` address, the `--host` it takes and the token it needs.
 * The default bind stays loopback.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, Server } from "node:net"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { runAppServe } from "../app-serve.js"

const freePort = () =>
  new Promise<number>(resolve => {
    const probe = createServer()
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })

describe("app serve in an E2B sandbox", () => {
  let dir: string
  let errors: string[]
  let listen: MockInstance<Server["listen"]>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-serve-e2b-"))
    await mkdir(join(dir, ".agentproto", "ui"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), "---\nschema: app/v1\n---\n", "utf8")
    await writeFile(join(dir, ".agentproto", "ui", "index.html"), "<html><head></head></html>", "utf8")
    vi.stubEnv("AGENTPROTO_HOME", join(dir, "home"))
    vi.stubEnv("AGENTPROTO_APP_SERVE_TOKEN", "")
    vi.stubEnv("PORT", "")
    errors = []
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
      errors.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    listen = vi.spyOn(Server.prototype, "listen")
  })

  afterEach(async () => {
    for (const server of listen.mock.contexts) await new Promise(done => (server as Server).close(done))
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  const serve = async (args: string[] = []) => {
    expect(await runAppServe([dir, ...args])).toBe(0)
    const server = listen.mock.contexts.at(-1) as Server
    const address = server.address() as { address: string; port: number }
    return { ...address, stderr: errors.join("") }
  }

  it("keeps the loopback bind and prints the command, the token and the e2b.app address", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "iabc123xyz")

    const { address, port, stderr } = await serve()

    expect(address).toBe("127.0.0.1")
    expect(stderr).toContain(`https://${port}-iabc123xyz.e2b.app/, tool calls and uploads are refused`)
    expect(stderr).toContain(`agentproto app serve ${dir} --host 0.0.0.0 --port ${port}`)
    expect(stderr).toMatch(/access token.*\.token/)
  })

  it("with --host 0.0.0.0, gives the address to open and where the token is", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "iabc123xyz")

    const { port, stderr } = await serve(["--host", "0.0.0.0"])

    expect(stderr).toContain(`https://${port}-iabc123xyz.e2b.app/?t=<token>`)
    expect(stderr).toMatch(/token.*\.token/)
  })

  it("repeats --access-token-file and --allow-origin, and names the file actually used", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "iabc123xyz")
    const tokenFile = relative(process.cwd(), join(dir, "my.token"))

    const { stderr } = await serve(["--access-token-file", tokenFile, "--allow-origin", "https://a.example.com"])

    expect(stderr).toContain(`--access-token-file ${join(dir, "my.token")} --allow-origin https://a.example.com`)
    expect(stderr).toContain(`access token (${join(dir, "my.token")})`)
  })

  it("names the env var when the token comes from it", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "iabc123xyz")
    vi.stubEnv("AGENTPROTO_APP_SERVE_TOKEN", "a-token-from-the-environment")

    const { stderr } = await serve()

    expect(stderr).toContain("access token ($AGENTPROTO_APP_SERVE_TOKEN)")
    expect(stderr).not.toContain("a-token-from-the-environment")
  })

  it("sees the public origin in --allow-origin, trailing slash or not", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "iabc123xyz")
    const port = await freePort()

    const { stderr } = await serve(["--port", String(port), "--allow-origin", `https://${port}-iabc123xyz.e2b.app/`])

    expect(stderr).toContain("can call tools on this server without any token")
  })

  it("says nothing about e2b outside a sandbox", async () => {
    vi.stubEnv("E2B_SANDBOX_ID", "")

    const { stderr } = await serve()

    expect(stderr).not.toContain("e2b")
  })
})
