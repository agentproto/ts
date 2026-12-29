import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { saveConfig } from "../config/config.js"
import { saveWorkspacesConfig } from "../config/workspaces-config.js"
import { saveAgentRoutineConsent } from "../routines/agent-routine-consent.js"

describe.skipIf(process.platform === "win32")("state file permissions", () => {
  let dir: string
  let home: string
  const mode = async (path: string) => (await stat(path)).mode & 0o777

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "state-permissions-"))
    home = join(dir, ".agentproto")
    vi.stubEnv("HOME", dir)
    vi.stubEnv("AGENTPROTO_HOME", undefined)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  it.each([
    { name: "config.json", write: (path?: string) => saveConfig({}, path) },
    { name: "workspaces.json", write: (path?: string) => saveWorkspacesConfig({ version: 1, workspaces: [] }, path) },
    { name: "consent.json", write: (path?: string) => saveAgentRoutineConsent(path, { consent: new Map(), revoked: new Map() }) },
  ])("creates and replaces $name with mode 0600", async ({ name, write }) => {
    const path = join(dir, name)
    await write(path)
    const firstMode = await mode(path)
    await chmod(path, 0o644)
    await write(path)
    expect(await mode(path)).toBe(0o600)
    expect(firstMode).toBe(0o600)
  })

  it("creates the default home with mode 0700", async () => {
    await saveWorkspacesConfig({ version: 1, workspaces: [] })
    expect(await mode(home)).toBe(0o700)
  })

  it("tightens only the default home directory owned by the current user", async () => {
    const volumes = join(home, "volumes")
    const apps = join(home, "apps")
    for (const path of [volumes, apps]) {
      await mkdir(path, { recursive: true })
      await chmod(path, 0o755)
    }
    await chmod(home, 0o755)

    await saveConfig({})
    expect(await mode(home)).toBe(0o700)
    expect(await mode(apps)).toBe(0o755)
    expect(await mode(volumes)).toBe(0o755)
  })

  it("preserves a shared home and leaves the default home uncreated", async () => {
    const shared = join(dir, "shared")
    await mkdir(shared)
    await chmod(shared, 0o775)
    vi.stubEnv("AGENTPROTO_HOME", shared)

    await saveConfig({})
    expect(await mode(shared)).toBe(0o775)
    expect(await mode(join(shared, "config.json"))).toBe(0o600)
    await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves a symlinked default home's target directory", async () => {
    const target = join(dir, "external")
    await mkdir(target)
    await chmod(target, 0o775)
    await symlink(target, home)

    await saveConfig({})
    expect(await mode(target)).toBe(0o775)
    expect(JSON.parse(await readFile(join(target, "config.json"), "utf8"))).toEqual({ version: 1 })
  })
})
