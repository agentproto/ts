import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { configFilePath, readConfigFile, writeConfigFile, writeConfigKey } from "./daemonConfigFile.js"
import { parseDaemonSection, setConfigKey } from "./daemonConfig.logic.js"

describe("configFilePath", () => {
  it("resolves ~/.agentproto/config.json from the given home", () => {
    expect(configFilePath("/home/me")).toBe("/home/me/.agentproto/config.json")
  })
})

describe("readConfigFile / writeConfigFile round-trip", () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), "apt-cfg-"))
    path = join(dir, "config.json")
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("returns {} when the file is missing", async () => {
    expect(await readConfigFile(path)).toEqual({})
  })

  it("returns {} on malformed JSON rather than throwing", async () => {
    await fs.writeFile(path, "{ not json", "utf8")
    expect(await readConfigFile(path)).toEqual({})
  })

  it("writes an edited knob and reads it back, version-stamped", async () => {
    await fs.writeFile(path, JSON.stringify({ version: 1, daemon: { port: 18790 } }), "utf8")

    const config = await readConfigFile(path)
    await writeConfigFile(setConfigKey(config, "daemon.idleReapAfterMs", 30000), path)

    const written = await readConfigFile(path)
    expect(written.version).toBe(1)
    expect(parseDaemonSection(written)).toEqual({ port: 18790, idleReapAfterMs: 30000 })
    // trailing newline (matches runtime saveConfig)
    expect(await fs.readFile(path, "utf8")).toMatch(/\n$/)
  })

  it("creates the parent directory when it does not exist", async () => {
    const nested = join(dir, "deep", "config.json")
    await writeConfigFile({ daemon: { resumeSessionsOnBoot: true } }, nested)
    expect(parseDaemonSection(await readConfigFile(nested))).toEqual({ resumeSessionsOnBoot: true })
  })
})

describe("strict read and write for the knobs the extension edits", () => {
  let dir: string
  let path: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), "apt-cfg-strict-"))
    path = join(dir, "config.json")
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("writeConfigKey refuses a file that exists but cannot be read as a JSON object, and leaves it as it was", async () => {
    for (const content of ['{ "daemon": { "port": 1 ', "[1]", "null", ""]) {
      await fs.writeFile(path, content, "utf8")
      const err = await writeConfigKey("daemon.idleReapMs", 5, path).catch((e: Error) => e)
      expect(err, content).toBeInstanceOf(Error)
      expect((err as Error).message).not.toContain("port")
      expect(await fs.readFile(path, "utf8")).toBe(content)
    }
  })

  it("writeConfigKey refuses a key written twice beside an access section, and leaves the file as it was", async () => {
    const content = '{ "access": { "doors": { "telegram": "registry" } }, "access": {} }'
    await fs.writeFile(path, content, "utf8")
    await expect(writeConfigKey("daemon.idleReapMs", 5, path)).rejects.toThrow(/names a key twice/)
    expect(await fs.readFile(path, "utf8")).toBe(content)
  })

  it.each([
    '{"apps":{"linkPolicy":{},"linkPolicy":{}}}',
    '{"apps":{"linkPolicy":{"enabled":true,"enabled":false}}}',
    '{"apps":{"link\\u0050olicy":{"enabled":true}},"apps":{}}',
    '{"apps":{"linkPolicy":null}}',
  ])("both writers preserve an invalid link policy in %j", async raw => {
    await fs.writeFile(path, raw)
    await expect(writeConfigKey("daemon.idleReapMs", 5, path)).rejects.toThrow("Fix apps.linkPolicy")
    await expect(writeConfigFile({}, path)).rejects.toThrow("Fix apps.linkPolicy")
    expect(await fs.readFile(path, "utf8")).toBe(raw)
  })

  it("keeps the duplicate-key check identical to the runtime's", async () => {
    const here = await fs.readFile(join(__dirname, "json-keys.ts"), "utf8")
    const runtime = await fs.readFile(join(__dirname, "..", "..", "..", "runtime", "src", "access", "json-keys.ts"), "utf8")
    expect(here).toBe(runtime)
  })

  it("writeConfigKey creates an absent file and edits a good one", async () => {
    await writeConfigKey("daemon.idleReapMs", 5, path)
    expect(JSON.parse(await fs.readFile(path, "utf8")).daemon.idleReapMs).toBe(5)
    await writeConfigKey("daemon.idleReapMs", 7, path)
    expect(JSON.parse(await fs.readFile(path, "utf8")).daemon.idleReapMs).toBe(7)
  })

  it("keeps a 0600 file at 0600 (never 0644), tightens a wider one, creates a new one at 0600, leaves no temporary file", async () => {
    await fs.writeFile(path, "{}", "utf8")
    await fs.chmod(path, 0o600)
    await writeConfigKey("daemon.idleReapMs", 5, path)
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600)
    await fs.chmod(path, 0o644)
    await writeConfigKey("daemon.idleReapMs", 6, path)
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600)
    await fs.rm(path)
    await writeConfigKey("daemon.idleReapMs", 7, path)
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600)
    expect((await fs.readdir(dir)).filter(n => n.includes(".tmp"))).toEqual([])
  })
})

describe("the configuration lock", () => {
  it("writeConfigKey waits for the lock another writer holds: nothing reaches the file meanwhile, then it lands", async () => {
    const { withConfigLock } = await import("./config-lock.js")
    const dir = await fs.mkdtemp(join(tmpdir(), "agp-vscode-lock-"))
    const file = join(dir, "config.json")
    await fs.writeFile(file, JSON.stringify({ keep: 1 }))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const holder = withConfigLock(file, async () => { entered(); await gate })
    await inside
    const pending = writeConfigKey("daemon.idleReapMs", 7, file)
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ keep: 1 })
    release()
    await holder
    await pending
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ keep: 1, daemon: { idleReapMs: 7 } })
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("a write is refused when the file changed after it was read: the change is kept, nothing is overwritten", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "agp-vscode-guard-"))
    const file = join(dir, "config.json")
    await fs.writeFile(file, JSON.stringify({ keep: 1 }))
    await expect(writeConfigFile({ keep: 1, mine: true }, file, { expectRaw: JSON.stringify({ keep: 0 }) })).rejects.toThrow(/changed while it was being written/)
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ keep: 1 })
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("keeps the lock module identical to the runtime's, which is the one the CLI and the daemon use", async () => {
    const here = await fs.readFile(join(__dirname, "config-lock.ts"), "utf8")
    const runtime = await fs.readFile(join(__dirname, "..", "..", "..", "runtime", "src", "config", "config-lock.ts"), "utf8")
    expect(here).toBe(runtime)
  })
})
