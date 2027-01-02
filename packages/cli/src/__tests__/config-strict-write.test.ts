/**
 * A `config.json` that exists but cannot be read as a JSON object (cut in half, hand-edit gone wrong) must never be rewritten from `{}`:
 * `agentproto config set|unset|edit` and `tool-modes set` refuse, say why, and leave the file byte for byte as it was. Throwaway HOME only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, chmodSync, readdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { FAKE_HOME } = vi.hoisted(() => ({ FAKE_HOME: { value: "" } }))
vi.mock("node:os", async importOriginal => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => FAKE_HOME.value }))

import { runConfig } from "../commands/config.js"
import { runToolModes } from "../commands/tool-modes.js"
import { runAcp } from "../commands/acp.js"
import { runDevices } from "../commands/devices.js"
import { runSettings } from "../commands/settings.js"
import { runMcp } from "../commands/mcp.js"
import { addAdapterToConfig, removeAdapterFromConfig, setAdapterAuthMode } from "../util/agentproto-config.js"
import { saveImportedMcps } from "@agentproto/runtime/mcp-imports"

const path = () => join(FAKE_HOME.value, ".agentproto", "config.json")
let err: string[]

const prevHome = process.env["AGENTPROTO_HOME"]

beforeEach(() => {
  // The runtime resolves its home from AGENTPROTO_HOME first: the test must not follow one set in the environment.
  delete process.env["AGENTPROTO_HOME"]
  FAKE_HOME.value = mkdtempSync(join(tmpdir(), "agp-strict-write-"))
  mkdirSync(join(FAKE_HOME.value, ".agentproto"), { recursive: true })
  err = []
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => { err.push(String(c)); return true })
})
afterEach(() => {
  vi.restoreAllMocks()
  if (prevHome === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prevHome
  rmSync(FAKE_HOME.value, { recursive: true, force: true })
})

const BROKEN = ['{ "daemon": { "port": 1234 ', "[1, 2]", "null", '"text"', ""]

describe("writers refuse to rewrite a config.json they cannot read", () => {
  for (const content of BROKEN) {
    it(`config set / unset / edit / tool-modes set leave ${JSON.stringify(content.slice(0, 20))} untouched`, async () => {
      writeFileSync(path(), content)
      expect(await runConfig(["set", "titler.model", "foo"])).not.toBe(0)
      expect(await runConfig(["unset", "titler.model"])).not.toBe(0)
      expect(await runToolModes(["set", "agent_start", "approve"])).not.toBe(0)
      expect(readFileSync(path(), "utf8")).toBe(content)
      expect(err.join("")).toMatch(/cannot be read|not valid JSON|not a JSON object/)
    })
  }

  it("an absent file is still created by `config set`, and a good one is updated", async () => {
    expect(await runConfig(["set", "titler.model", "foo"])).toBe(0)
    expect(JSON.parse(readFileSync(path(), "utf8")).titler.model).toBe("foo")
    expect(await runConfig(["set", "titler.model", "bar"])).toBe(0)
    expect(JSON.parse(readFileSync(path(), "utf8")).titler.model).toBe("bar")
  })
})

describe("the writers that were missed", () => {
  for (const content of BROKEN) {
    const label = JSON.stringify(content.slice(0, 20))
    it(`acp add leaves ${label} untouched`, async () => {
      writeFileSync(path(), content)
      expect(await runAcp(["add", "myagent", "--bin", "/usr/bin/true"])).not.toBe(0)
      expect(readFileSync(path(), "utf8")).toBe(content)
    })
    it(`acp rm leaves ${label} untouched`, async () => {
      writeFileSync(path(), content)
      expect(await runAcp(["rm", "myagent"])).not.toBe(0)
      expect(readFileSync(path(), "utf8")).toBe(content)
    })
    it(`the adapter helpers (adapters/install/auth provider set) leave ${label} untouched and say nothing of its content`, async () => {
      writeFileSync(path(), content)
      await expect(addAdapterToConfig("@agentproto/adapter-x")).rejects.toThrow()
      await expect(removeAdapterFromConfig("@agentproto/adapter-x")).rejects.toThrow()
      await expect(setAdapterAuthMode("claude-code", "api-key")).rejects.toThrow()
      expect(readFileSync(path(), "utf8")).toBe(content)
      const thrown = await addAdapterToConfig("x").catch((e: Error) => e.message)
      expect(String(thrown)).not.toContain("port")
    })
  }

  it("mcp mount-default reads the file strictly BEFORE it creates the bundle, and leaves both alone", async () => {
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "a", alias: "a", addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "a", source: "claude-code", scope: "global", name: "a", type: "http", url: "https://x.example" } }],
    })
    writeFileSync(path(), '{ "daemon": { "port": 1 ')
    const before = readdirSync(join(FAKE_HOME.value, ".agentproto")).sort()
    expect(await runMcp(["mount-default", "claude-code", "a"], { interactive: true })).toBe(1)
    expect(readFileSync(path(), "utf8")).toBe('{ "daemon": { "port": 1 ')
    expect(readdirSync(join(FAKE_HOME.value, ".agentproto")).sort()).toEqual(before)
    expect(err.join("")).toMatch(/not valid JSON/)
    expect(err.join("")).not.toContain("port")
  })

  it("the adapter helpers refuse a file that is a JSON array, and a good file keeps its 0600 mode and gets no temporary leftovers", async () => {
    writeFileSync(path(), "[]")
    await expect(addAdapterToConfig("x")).rejects.toThrow(/not a JSON object/)
    expect(readFileSync(path(), "utf8")).toBe("[]")

    writeFileSync(path(), JSON.stringify({ keep: 1 }))
    chmodSync(path(), 0o600)
    await addAdapterToConfig("@agentproto/adapter-x")
    await setAdapterAuthMode("claude-code", "api-key")
    expect(statSync(path()).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path(), "utf8"))).toMatchObject({ keep: 1, adapters: ["@agentproto/adapter-x"] })
    expect(readdirSync(join(FAKE_HOME.value, ".agentproto")).filter(n => n.endsWith(".tmp"))).toEqual([])
    expect(existsSync(`${path()}.tmp`)).toBe(false)
  })
})

describe("config edit, devices and settings import", () => {
  for (const content of BROKEN) {
    const label = JSON.stringify(content.slice(0, 20))
    it(`config edit refuses ${label} before it opens an editor`, async () => {
      writeFileSync(path(), content)
      process.env["EDITOR"] = "/usr/bin/false"
      expect(await runConfig(["edit"])).toBe(1)
      expect(readFileSync(path(), "utf8")).toBe(content)
      expect(err.join("")).toMatch(/nothing was written/)
    })
    it(`devices share-inference and allow-spawn leave ${label} untouched`, async () => {
      writeFileSync(path(), content)
      expect(await runDevices(["share-inference", "on"])).toBe(1)
      expect(await runDevices(["allow-spawn", "on"])).toBe(1)
      expect(readFileSync(path(), "utf8")).toBe(content)
      expect(err.join("")).toMatch(/nothing was written/)
    })
  }

  it("settings import stops with one clean line, before writing anything, dry run included", async () => {
    const bundle = join(FAKE_HOME.value, "bundle.json")
    writeFileSync(bundle, JSON.stringify({ version: 1, adapters: [], harnessPresets: [], authProfiles: [], llmEndpoints: [], mcpServers: [], configSkipped: [], config: { titler: { model: "x" } } }))
    writeFileSync(path(), '{ "daemon": { "port": 1 ')
    const before = readdirSync(join(FAKE_HOME.value, ".agentproto")).sort()
    for (const flag of ["--yes", "--dry-run"]) {
      err = []
      expect(await runSettings(["import", bundle, flag]), flag).toBe(1)
      expect(err.join("")).toMatch(/^agentproto settings import: .*nothing was written/s)
      expect(err.join("")).not.toMatch(/\n\s+at /)
    }
    expect(readFileSync(path(), "utf8")).toBe('{ "daemon": { "port": 1 ')
    expect(readdirSync(join(FAKE_HOME.value, ".agentproto")).sort()).toEqual(before)
  })
})

describe("every writer waits for the configuration lock", () => {
  /** Holds the lock on config.json, runs `start` (a writer), checks it has not written while the lock is held, releases, and returns what it answered. */
  async function whileLocked<T>(seed: Record<string, unknown>, start: () => Promise<T>, holdMs = 250): Promise<{ result: T; during: string; after: string }> {
    const { withConfigLock } = await import("@agentproto/runtime/config")
    writeFileSync(path(), JSON.stringify(seed))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const holder = withConfigLock(path(), async () => { entered(); await gate })
    await inside
    const pending = start()
    await new Promise(resolve => setTimeout(resolve, holdMs))
    const during = readFileSync(path(), "utf8")
    release()
    await holder
    const result = await pending
    return { result, during, after: readFileSync(path(), "utf8") }
  }
  const seedText = (seed: Record<string, unknown>): string => JSON.stringify(seed)

  it("acp add", async () => {
    const seed = { keep: 1 }
    const { result, during, after } = await whileLocked(seed, () => runAcp(["add", "myagent", "--bin", "/usr/bin/true"]))
    expect(result).toBe(0)
    expect(during).toBe(seedText(seed))
    expect(JSON.parse(after).acpAgents.myagent).toBeDefined()
  })

  it("acp rm", async () => {
    const seed = { keep: 1, acpAgents: { myagent: { bin: "/usr/bin/true" } } }
    const { result, during, after } = await whileLocked(seed, () => runAcp(["rm", "myagent"]))
    expect(result).toBe(0)
    expect(during).toBe(seedText(seed))
    expect(JSON.parse(after).acpAgents).toBeUndefined()
  })

  it("tool-modes set", async () => {
    const seed = { keep: 1 }
    const { result, during, after } = await whileLocked(seed, () => runToolModes(["set", "app:crm/send_mail", "approve"]))
    expect(result).toBe(0)
    expect(during).toBe(seedText(seed))
    expect(JSON.parse(after).tools.modes["app:crm/send_mail"]).toMatchObject({ mode: "approve" })
  })

  it("devices share-inference and allow-spawn", async () => {
    for (const [sub, key] of [["share-inference", "deviceInferenceShare"], ["allow-spawn", "deviceSpawnAllow"]] as const) {
      const seed = { keep: 1 }
      const { result, during, after } = await whileLocked(seed, () => runDevices([sub, "on"]))
      expect(result).toBe(0)
      expect(during).toBe(seedText(seed))
      expect(JSON.parse(after).features[key]).toBe(true)
    }
  })

  it("the adapter helpers", async () => {
    const runs: Array<() => Promise<unknown>> = [
      () => addAdapterToConfig("@agentproto/adapter-x"),
      () => removeAdapterFromConfig("@agentproto/adapter-x"),
      () => setAdapterAuthMode("claude-code", "api-key"),
    ]
    for (const run of runs) {
      const seed = { keep: 1, adapters: ["@agentproto/adapter-x"] }
      const { during, after } = await whileLocked(seed, run)
      expect(during).toBe(seedText(seed))
      expect(after).not.toBe(during)
    }
  })

  it("mcp mount-default (the link in defaults.harnesses)", async () => {
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "a", alias: "a", addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "a", source: "claude-code", scope: "global", name: "a", type: "http", url: "https://x.example" } }],
    })
    const seed = { keep: 1 }
    const { result, during, after } = await whileLocked(seed, () => runMcp(["mount-default", "claude-code", "a"], { interactive: true }))
    expect(result).toBe(0)
    expect(during).toBe(seedText(seed))
    expect(JSON.parse(after).defaults.harnesses["claude-code"].bundles).toContain("harness-claude-code")
  })

  it("settings import (the config keys)", async () => {
    const bundle = join(FAKE_HOME.value, "bundle.json")
    writeFileSync(bundle, JSON.stringify({ version: 1, sourceHost: "h", createdAt: "2026-01-01T00:00:00.000Z", adapters: [], harnessPresets: [], authProfiles: [], llmEndpoints: [], mcpServers: [], configSkipped: [], config: { titler: { model: "x" } } }))
    const seed = { keep: 1 }
    const { result, during, after } = await whileLocked(seed, () => runSettings(["import", bundle, "--yes"]), 3000)
    expect(result).toBe(0)
    expect(during).toBe(seedText(seed))
    expect(JSON.parse(after)).toMatchObject({ keep: 1, titler: { model: "x" } })
  })

  it("config edit says the file is not locked while it is edited", async () => {
    writeFileSync(path(), JSON.stringify({ keep: 1 }))
    process.env["EDITOR"] = "/usr/bin/true"
    expect(await runConfig(["edit"])).toBe(0)
    expect(err.join("")).toMatch(/not locked while you edit/)
    expect(JSON.parse(readFileSync(path(), "utf8"))).toMatchObject({ keep: 1 })
  })
})
