/** What a program launched for an MCP server sees of the daemon's environment: a basic set, plus what its entry declares. */

import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openMcpClient } from "../client-pool.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mcp-env-"))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

/** Starts a program that writes its environment and leaves: the handshake fails, the file stays. */
async function environmentOf(env: Record<string, string>): Promise<Record<string, string>> {
  const program = join(dir, "dump")
  const out = join(dir, "env")
  await writeFile(program, `#!/bin/sh\nenv > "${out}"\n`)
  await chmod(program, 0o755)
  await openMcpClient({ type: "stdio", command: program, args: [], env }, { label: "test" }).catch(() => {})
  return Object.fromEntries(
    (await readFile(out, "utf8"))
      .split("\n")
      .filter(line => line.includes("="))
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
}

describe.skipIf(process.platform === "win32")("the environment of a launched MCP program", () => {
  it("does not inherit the daemon's environment", async () => {
    vi.stubEnv("FIXTURE_DAEMON_ONLY", "fixture-value")
    const seen = await environmentOf({})
    expect(seen).not.toHaveProperty("FIXTURE_DAEMON_ONLY")
    expect(seen.PATH).toBe(process.env.PATH)
    expect(seen.HOME).toBe(process.env.HOME)
  })

  it("receives what the entry declares, a placeholder still expanded", async () => {
    vi.stubEnv("FIXTURE_SOURCE", "from-the-daemon")
    const seen = await environmentOf({ DECLARED: "plain", REFERENCED: "${FIXTURE_SOURCE}" })
    expect(seen).toMatchObject({ DECLARED: "plain", REFERENCED: "from-the-daemon" })
    expect(seen).not.toHaveProperty("FIXTURE_SOURCE")
  })

  it("keeps the daemon's identity and home, which a bridge back to the daemon reads", async () => {
    vi.stubEnv("AGENTPROTO_DAEMON_PID", "4242")
    vi.stubEnv("AGENTPROTO_HOME", join(dir, "home"))
    expect(await environmentOf({})).toMatchObject({ AGENTPROTO_DAEMON_PID: "4242", AGENTPROTO_HOME: join(dir, "home") })
  })

  it("names the daemon variables a failed program was not given, never their values", async () => {
    vi.stubEnv("FIXTURE_NEEDED_TOKEN", "fixture-secret")
    vi.stubEnv("FIXTURE_UNRELATED", "fixture-other")
    vi.stubEnv("HTTPS_PROXY", "http://fixture.invalid:3128")
    const program = join(dir, "needs")
    await writeFile(program, `#!/bin/sh\necho "FIXTURE_NEEDED_TOKEN is required" >&2\nexit 1\n`)
    await chmod(program, 0o755)
    const failure = await openMcpClient({ type: "stdio", command: program, args: [] }, { label: "test" }).then(
      () => "",
      (err: Error) => err.message,
    )
    expect(failure).toContain("not passed to it: FIXTURE_NEEDED_TOKEN, HTTPS_PROXY")
    expect(failure).not.toContain("FIXTURE_UNRELATED")
    expect(failure).not.toContain("fixture-secret")
    expect(failure).not.toContain("fixture.invalid")
  })
})
