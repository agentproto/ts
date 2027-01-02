/**
 * What a program launched for an MCP server sees of the daemon's environment: for a new import, a basic set
 * plus what its entry declares; for an import accepted earlier, the whole environment, with a warning.
 */

import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openMcpClient } from "../client-pool.js"
import { resolveImportConnection } from "../import-resolve.js"
import { addImport, loadImportedMcps, saveImportedMcps, type ImportedMcpEntry, type ImportedMcpsConfig } from "../imports.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mcp-env-"))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const EMPTY: ImportedMcpsConfig = { version: 1, imports: [] }
const out = () => join(dir, "env")

/** A program that writes its environment and leaves: the handshake fails, the file stays. */
async function program(body = `env > "${out()}"`): Promise<string> {
  const path = join(dir, "program")
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return path
}

const snapshot = (command: string, env: Record<string, string>) =>
  ({ id: "fixture:env", name: "env", source: "claude-code", scope: "user", type: "stdio", command, args: [], env }) as const

/** Writes the entry to a file and reads it back, as the daemon does. */
async function stored(config: ImportedMcpsConfig): Promise<ImportedMcpEntry> {
  const path = join(dir, "imported-mcps.json")
  await saveImportedMcps(config, path)
  return (await loadImportedMcps(path)).imports[0]!
}

const added = async (env: Record<string, string> = {}, body?: string) =>
  stored(addImport(EMPTY, { snapshot: snapshot(await program(body), env) }))

/** An entry as written before this rule: it carries no mention of it. */
async function accepted(env: Record<string, string> = {}): Promise<ImportedMcpEntry> {
  const { programEnv: _, ...entry } = await added(env)
  return stored({ version: 1, imports: [entry] })
}

async function launch(entry: ImportedMcpEntry): Promise<string> {
  const { config } = await resolveImportConnection(entry)
  return openMcpClient(config, { label: `import "${entry.alias}"` }).then(
    () => "",
    (err: Error) => err.message,
  )
}

async function seen(entry: ImportedMcpEntry): Promise<Record<string, string>> {
  await launch(entry)
  return Object.fromEntries(
    (await readFile(out(), "utf8"))
      .split("\n")
      .filter(line => line.includes("="))
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
}

describe.skipIf(process.platform === "win32")("the environment of a new import's program", () => {
  it("does not inherit the daemon's environment", async () => {
    vi.stubEnv("FIXTURE_DAEMON_ONLY", "fixture-value")
    const env = await seen(await added())
    expect(env).not.toHaveProperty("FIXTURE_DAEMON_ONLY")
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
  })

  it("receives what the entry declares, a placeholder still expanded", async () => {
    vi.stubEnv("FIXTURE_SOURCE", "from-the-daemon")
    const env = await seen(await added({ DECLARED: "plain", REFERENCED: "${FIXTURE_SOURCE}" }))
    expect(env).toMatchObject({ DECLARED: "plain", REFERENCED: "from-the-daemon" })
    expect(env).not.toHaveProperty("FIXTURE_SOURCE")
  })

  it("keeps the daemon's identity and home, which a bridge back to the daemon reads", async () => {
    vi.stubEnv("AGENTPROTO_DAEMON_PID", "4242")
    vi.stubEnv("AGENTPROTO_HOME", join(dir, "home"))
    expect(await seen(await added())).toMatchObject({ AGENTPROTO_DAEMON_PID: "4242", AGENTPROTO_HOME: join(dir, "home") })
  })

  it("is not started when it refers to a variable the daemon does not have, and the failure names it", async () => {
    vi.stubEnv("FIXTURE_ABSENT", undefined)
    const failure = await launch(await added({ TOKEN: "${FIXTURE_ABSENT}", OPTIONAL: "${FIXTURE_ABSENT:-x}" }))
    expect(failure).toContain("not set for the daemon: FIXTURE_ABSENT")
    await expect(access(out())).rejects.toThrow()
  })

  it("names the daemon variables a failed program was not given, never their values", async () => {
    vi.stubEnv("FIXTURE_NEEDED_TOKEN", "fixture-secret")
    vi.stubEnv("FIXTURE_UNRELATED", "fixture-other")
    vi.stubEnv("HTTPS_PROXY", "http://fixture.invalid:3128")
    const failure = await launch(await added({}, `echo "FIXTURE_NEEDED_TOKEN is required" >&2\nexit 1`))
    expect(failure).toContain("not passed to it: FIXTURE_NEEDED_TOKEN, HTTPS_PROXY")
    expect(failure).not.toContain("FIXTURE_UNRELATED")
    expect(failure).not.toContain("fixture-secret")
    expect(failure).not.toContain("fixture.invalid")
  })
})

describe.skipIf(process.platform === "win32")("the environment of an import accepted earlier", () => {
  it("is still the daemon's, with a warning that names variables only", async () => {
    vi.stubEnv("FIXTURE_DAEMON_ONLY", "fixture-value")
    vi.stubEnv("FIXTURE_ABSENT", undefined)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const env = await seen(await accepted({ DECLARED: "declared-value", TOKEN: "${FIXTURE_ABSENT}" }))
    expect(env).toMatchObject({ FIXTURE_DAEMON_ONLY: "fixture-value", DECLARED: "declared-value" })
    const said = warn.mock.calls.flat().join("\n")
    expect(said).toContain("declares: DECLARED, TOKEN")
    expect(said).toContain("not set for the daemon: FIXTURE_ABSENT")
    expect(said).not.toContain("declared-value")
    expect(said).not.toContain("fixture-value")
  })

  it("stays so when the same program is imported again, not when the program changes", async () => {
    const entry = await accepted()
    const config: ImportedMcpsConfig = { version: 1, imports: [entry] }
    const same = addImport(config, { snapshot: snapshot(entry.snapshot.command!, {}) })
    expect(same.imports[0]!.programEnv).toBeUndefined()
    const changed = addImport(config, { snapshot: snapshot(`${entry.snapshot.command}-other`, {}) })
    expect(changed.imports[0]!.programEnv).toBe("declared")
  })
})
