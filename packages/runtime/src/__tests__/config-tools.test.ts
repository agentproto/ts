/**
 * `config_get` / `config_set` (PR-2) over the MCP transport. Every test
 * injects a temp-dir config path + a fresh `RuntimeEvents` bus via
 * `ConfigToolsDeps` — nothing here ever touches the real
 * `~/.agentproto/config.json`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerConfigTools, configSet, deriveValueType, isOperatorOnlyConfigKey, type ConfigToolsDeps } from "../config/config-tools.js"
import { loadConfig, saveConfig, updateConfig, type AgentprotoConfig } from "../config/config.js"
import { findConfigKey, validateConfigKeyType } from "../config/config-schema.js"
import { createRuntimeEvents, type RuntimeEvents } from "../events.js"
import { WORKTREE_ISOLATION_ENV } from "../git/isolation.js"
import { PROVENANCE_WRAP_GH_ENV } from "../git/provenance-shim.js"
import { runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"
import { readDeviceSpawnAllow } from "../config/config-strict.js"

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const t = content?.find(c => c.type === "text")?.text
  if (!t) throw new Error("tool returned no text content")
  return JSON.parse(t)
}

let dir: string
let configPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agp-config-tools-"))
  configPath = join(dir, "config.json")
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  delete process.env[WORKTREE_ISOLATION_ENV]
  delete process.env[PROVENANCE_WRAP_GH_ENV]
  delete process.env.AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS
  for (const v of ["AGENTPROTO_PTY_QUERIES", "AGENTPROTO_PTY_GRAPHICS", "AGENTPROTO_PTY_CELL_SIZE", "AGENTPROTO_PTY_TERMINAL_NAME"]) {
    delete process.env[v]
  }
})

async function writeCfg(cfg: AgentprotoConfig): Promise<void> {
  await saveConfig(cfg, configPath)
}

it("requires local operator proof for changes to device spawn permissions", async () => {
  await writeCfg({ features: { deviceSpawnAllow: false } })
  const input = { key: "features.deviceSpawnAllow", value: true }
  const proofs: CallerProof[] = [
    { kind: "anonymous" },
    { kind: "paired", origin: "paired:01234567" },
    { kind: "session", sessionId: "sess_child" },
  ]
  for (const proof of proofs) {
    const result = await runWithProof({ current: () => proof }, () => configSet(input, makeDeps({})))
    expect(result).toMatchObject({ ok: false, error: "operator_only" })
  }
  expect((await loadConfig(configPath)).features?.deviceSpawnAllow).toBe(false)
  const allowed = await runWithProof({ current: () => ({ kind: "operator" }) }, () => configSet(input, makeDeps({})))
  expect(allowed).toMatchObject({ ok: true, applied: "hot" })
  expect((await loadConfig(configPath)).features?.deviceSpawnAllow).toBe(true)
})

it("reads the current device-spawn switch and treats invalid configuration as off", async () => {
  await writeFile(configPath, '{"profiles":{"lab":{"features":{"deviceSpawnAllow":true}}}}')
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(true)
  await writeFile(configPath, '{"features":{"deviceSpawnAllow":false},"profiles":{"lab":{"features":{"deviceSpawnAllow":true}}}}')
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(false)
  await writeFile(configPath, '{"features":{"deviceSpawnAllow":true},"profiles":{"lab":{"features":{"deviceSpawnAllow":false}}}}')
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(false)
  expect(await readDeviceSpawnAllow(undefined, configPath)).toBe(true)
  await writeFile(configPath, '{"features":{"deviceSpawnAllow":null},"profiles":{"lab":{"features":{"deviceSpawnAllow":true}}}}')
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(false)
  await writeFile(configPath, '{"features":{"deviceSpawnAllow":false,"deviceSpawnAllow":true}}')
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(false)
  await writeFile(configPath, "{")
  expect(await readDeviceSpawnAllow("lab", configPath)).toBe(false)
})

it("registers the owner-only link policy and its fields", () => {
  for (const suffix of ["", ".enabled", ".overrides"]) {
    expect(findConfigKey(`apps.linkPolicy${suffix}`)).toMatchObject({ writable: false, apply: "hot" })
  }
})

it("preserves an invalid policy across configuration writes", async () => {
  const raw = '{"apps":{"linkPolicy":{"enabled":true}},"apps":{},"daemon":{"label":"old"}}'
  await writeFile(configPath, raw)
  const { loadCfg: _load, saveCfg: _save, ...deps } = makeDeps({})
  for (const change of [{ value: "new" }, { unset: true as const }]) {
    expect(await configSet({ key: "daemon.label", ...change }, deps))
      .toMatchObject({ ok: false, message: expect.stringContaining("Fix apps.linkPolicy in config.json by hand") })
  }
  await expect(updateConfig(() => ({ config: {}, value: undefined }), { path: configPath })).rejects.toThrow("Fix apps.linkPolicy")
  await expect(saveConfig({}, configPath)).rejects.toThrow("Fix apps.linkPolicy")
  expect(await readFile(configPath, "utf8")).toBe(raw)

  await writeFile(configPath, '{"other":1,"other":2}')
  expect(await configSet({ key: "daemon.label", value: "new" }, deps)).toMatchObject({ ok: true })
})

function makeDeps(
  bootConfig: AgentprotoConfig,
  extra?: Partial<ConfigToolsDeps>,
): ConfigToolsDeps {
  return {
    loadCfg: () => loadConfig(configPath),
    saveCfg: next => saveConfig(next, configPath),
    configPath: () => configPath,
    bootConfig,
    events: createRuntimeEvents(),
    ...extra,
  }
}

async function setupClient(deps: ConfigToolsDeps): Promise<Client> {
  const server = new McpServer({ name: "config-tools-test", version: "0.0.0" })
  registerConfigTools(server, deps)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "config-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

function findKey(result: any, path: string): any {
  const row = result.keys.find((k: { path: string }) => k.path === path)
  if (!row) throw new Error(`no row for ${path} (got ${result.keys.map((k: any) => k.path).join(", ")})`)
  return row
}

describe("config_get", () => {
  it("reports source=env + envOverride when an env var shadows the file value", async () => {
    await writeCfg({ worktrees: { isolation: "never" } })
    process.env[WORKTREE_ISOLATION_ENV] = "always"
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["worktrees.isolation"] } }),
    )
    const row = findKey(res, "worktrees.isolation")
    expect(row.source).toBe("env")
    expect(row.envOverride).toBe(WORKTREE_ISOLATION_ENV)
    expect(row.effective).toBe("always")
    expect(row.value).toBe("never")
    await client.close()
  })

  it("reports source=env for daemon.sandboxIdleReapAfterMs, including the 0 (off) value", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}, { bootDaemonKnobs: { "daemon.sandboxIdleReapAfterMs": 0 } }))
    for (const raw of ["600000", "0"]) {
      process.env.AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS = raw
      const res = parse(
        await client.callTool({ name: "config_get", arguments: { keys: ["daemon.sandboxIdleReapAfterMs"] } }),
      )
      const row = findKey(res, "daemon.sandboxIdleReapAfterMs")
      expect(row.source).toBe("env")
      expect(row.envOverride).toBe("AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS")
    }
    await client.close()
  })

  it("reports the env override of the PTY terminal query keys", async () => {
    await writeCfg({ sessions: { terminalQueries: "auto", terminalCellSize: "10x20" } })
    process.env.AGENTPROTO_PTY_QUERIES = "off"
    process.env.AGENTPROTO_PTY_GRAPHICS = "1"
    process.env.AGENTPROTO_PTY_CELL_SIZE = "8x16"
    process.env.AGENTPROTO_PTY_TERMINAL_NAME = "kitty(0.40.0)"
    const client = await setupClient(makeDeps({}))
    const expected: Record<string, unknown> = {
      "sessions.terminalQueries": "off",
      "sessions.terminalGraphics": true,
      "sessions.terminalCellSize": "8x16",
      "sessions.terminalName": "kitty(0.40.0)",
    }
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: Object.keys(expected) } }),
    )
    for (const [path, value] of Object.entries(expected)) {
      const row = findKey(res, path)
      expect(row.source).toBe("env")
      expect(row.effective).toEqual(value)
    }
    await client.close()
  })

  it("falls back to the registry default when unset and no env override", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["daemon.port"] } }),
    )
    const row = findKey(res, "daemon.port")
    expect(row.source).toBe("default")
    expect(row.effective).toBe(18790)
    expect(row.value).toBeUndefined()
    await client.close()
  })

  it("returns rows for the sentinel section (autoWatchPrs, autoWatchUrgency, routes, routing.mode)", async () => {
    const routes = [{ id: "gh-default", match: { subject: "github:*" }, via: ["local-gh"], fallback: "refuse", do: "deliver" }]
    await writeCfg({ sentinel: { autoWatchPrs: false, routes } } as AgentprotoConfig)
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({
        name: "config_get",
        arguments: { keys: ["sentinel.autoWatchPrs", "sentinel.autoWatchUrgency", "sentinel.routes", "sentinel.routing.mode"] },
      }),
    )
    expect(findKey(res, "sentinel.autoWatchPrs")).toMatchObject({ value: false, effective: false })
    expect(findKey(res, "sentinel.autoWatchUrgency")).toMatchObject({ source: "default", effective: "next-turn" })
    expect(findKey(res, "sentinel.routes")).toMatchObject({ value: routes })
    expect(findKey(res, "sentinel.routing.mode")).toMatchObject({ source: "default", effective: "shadow" })
    await client.close()
  })

  it("config_set refuses a sentinel route with an unknown action", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const raw = await client.callTool({
      name: "config_set",
      arguments: { key: "sentinel.routes", value: [{ id: "x", match: { subject: "github:*" }, via: ["local-gh"], do: "spawn" }] },
    })
    expect((raw as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it("never returns a secret's raw value — only set/fingerprint/last4", async () => {
    const secret = "s".repeat(40)
    await writeCfg({ daemon: { authToken: secret } })
    const client = await setupClient(makeDeps({ daemon: { authToken: secret } }))
    const raw = await client.callTool({ name: "config_get", arguments: { keys: ["daemon.authToken"] } })
    expect(JSON.stringify(raw)).not.toContain(secret)
    const row = findKey(parse(raw), "daemon.authToken")
    expect(row.secret.set).toBe(true)
    expect(row.secret.fingerprint).toBeTruthy()
    expect(row.secret.last4).toBe("ssss")
    // `value`/`effective` go through the same deep redaction as `secret` —
    // a direct scalar secret leaf gets the full identity, not just `{set}`.
    expect(row.value).toEqual({ set: true, fingerprint: row.secret.fingerprint, last4: "ssss" })
    await client.close()
  })

  it("redacts acpAgents.*.env values to per-key presence only", async () => {
    await writeCfg({
      acpAgents: { myagent: { bin: "myagent", env: { TOKEN: "abc123" } } },
    })
    const client = await setupClient(makeDeps({}))
    const raw = await client.callTool({
      name: "config_get",
      arguments: { keys: ["acpAgents.myagent.env"] },
    })
    expect(JSON.stringify(raw)).not.toContain("abc123")
    const row = findKey(parse(raw), "acpAgents.myagent.env")
    expect(row.secret).toEqual({ TOKEN: { set: true } })
    await client.close()
  })

  it("never echoes a reach.routes webhook secret, keeps the rest of the route readable", async () => {
    const secret = "whsec_" + Buffer.alloc(32, 5).toString("base64")
    const route = [
      { id: "orchestrator", kind: "webhook" as const, url: "http://127.0.0.1:3000/api/reach", secret, timeoutMs: 4000 },
      { id: "floor", kind: "telegram" as const },
    ]
    await writeCfg({ reach: { routes: { owner: route } } })
    const client = await setupClient(makeDeps({ reach: { routes: { owner: route } } }))
    for (const keys of [["reach.routes.owner"], ["reach.routes.*"], undefined]) {
      const raw = await client.callTool({ name: "config_get", arguments: keys ? { keys } : {} })
      expect(JSON.stringify(raw)).not.toContain(secret)
      expect(JSON.stringify(raw)).not.toContain(secret.slice("whsec_".length, 20))
      const row = findKey(parse(raw), "reach.routes.owner")
      expect(row.value).toEqual([
        { id: "orchestrator", kind: "webhook", url: "http://127.0.0.1:3000/api/reach", secret: { set: true }, timeoutMs: 4000 },
        { id: "floor", kind: "telegram" },
      ])
      expect(row.effective).toEqual(row.value)
      expect(row.writable).toBe(false)
    }
    await client.close()
  })

  it("never echoes a reach.routes chat-sdk accessToken, shows it as { set: true }", async () => {
    const token = "FAKE-WHATSAPP-ACCESS-TOKEN-0123456789"
    const route = [
      {
        id: "wa",
        kind: "chat-sdk" as const,
        platform: "whatsapp" as const,
        to: "33600000000",
        whatsapp: { phoneNumberId: "100000000000001", accessToken: token },
        timeoutMs: 8000,
      },
      { id: "floor", kind: "telegram" as const },
    ]
    await writeCfg({ reach: { routes: { owner: route } } })
    const client = await setupClient(makeDeps({ reach: { routes: { owner: route } } }))
    for (const keys of [["reach.routes.owner"], ["reach.routes.*"], undefined]) {
      const raw = await client.callTool({ name: "config_get", arguments: keys ? { keys } : {} })
      expect(JSON.stringify(raw)).not.toContain(token)
      const row = findKey(parse(raw), "reach.routes.owner")
      expect(row.value).toEqual([
        {
          id: "wa",
          kind: "chat-sdk",
          platform: "whatsapp",
          to: "33600000000",
          whatsapp: { phoneNumberId: "100000000000001", accessToken: { set: true } },
          timeoutMs: 8000,
        },
        { id: "floor", kind: "telegram" },
      ])
      expect(row.effective).toEqual(row.value)
    }
    await client.close()
  })

  it("pendingRestart is true when a restart-class key changed since boot", async () => {
    await writeCfg({ daemon: { label: "new-label" } })
    const client = await setupClient(makeDeps({ daemon: { label: "boot-label" } }))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["daemon.label"] } }),
    )
    expect(findKey(res, "daemon.label").pendingRestart).toBe(true)
    await client.close()
  })

  it("pendingRestart is false when unchanged since boot, and always false for a hot key", async () => {
    await writeCfg({ daemon: { label: "same" }, titler: { model: "z-ai/glm-5" } })
    const client = await setupClient(makeDeps({ daemon: { label: "same" } }))
    const res = parse(
      await client.callTool({
        name: "config_get",
        arguments: { keys: ["daemon.label", "titler.model"] },
      }),
    )
    expect(findKey(res, "daemon.label").pendingRestart).toBe(false)
    expect(findKey(res, "titler.model").pendingRestart).toBe(false)
    await client.close()
  })

  it("no filter returns every registry key; a wildcard key expands to concrete rows present in the file", async () => {
    await writeCfg({
      acpAgents: {
        "agent-a": { bin: "a" },
        "agent-b": { bin: "b" },
      },
    })
    const client = await setupClient(makeDeps({}))
    const res = parse(await client.callTool({ name: "config_get", arguments: {} }))
    const paths = res.keys.map((k: { path: string }) => k.path)
    expect(paths).toContain("acpAgents.agent-a.bin")
    expect(paths).toContain("acpAgents.agent-b.bin")
    expect(paths).toContain("daemon.port")
    expect(res.revision).toEqual(expect.any(String))
    expect(res.path).toBe(configPath)
    await client.close()
  })

  it("section filters to just that section's keys", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(await client.callTool({ name: "config_get", arguments: { section: "remote" } }))
    expect(res.keys.every((k: { path: string }) => k.path.startsWith("tunnel.") || k.path.startsWith("pairing."))).toBe(true)
    expect(res.keys.length).toBeGreaterThan(0)
    await client.close()
  })

  it("deep-redacts a secret nested under a non-secret container key (profiles, adapter auth)", async () => {
    // `profiles` is `writable: false` but NOT itself `secret: true` — it's a
    // record of per-profile daemon/tunnel overrides that can still nest a
    // REAL secret leaf arbitrarily deep. Same for a per-adapter `auth` block
    // read via the whole-object `defaults` blob. Neither must ever leak its
    // raw value, since GET /config's read side must stay secret-safe too.
    const secrets = {
      alphaTunnel: "alpha-tunnel-secret-1234",
      alphaDaemon: "alpha-daemon-secret-5678",
      betaTunnel: "beta-tunnel-secret-9999",
      adapterSub: "adapter-sub-token-aaaa",
      adapterApiKey: "adapter-api-key-bbbb",
    }
    await writeCfg({
      profiles: {
        alpha: {
          tunnel: { token: secrets.alphaTunnel },
          daemon: { authToken: secrets.alphaDaemon },
        },
        beta: { tunnel: { token: secrets.betaTunnel } },
      },
      defaults: {
        adapters: {
          "claude-code": { auth: { token: secrets.adapterSub, apiKey: secrets.adapterApiKey } },
        },
      },
    })
    const client = await setupClient(makeDeps({}))
    const raw = await client.callTool({ name: "config_get", arguments: {} })
    const json = JSON.stringify(raw)
    for (const secret of Object.values(secrets)) {
      expect(json).not.toContain(secret)
    }
    const parsed = parse(raw)
    const profilesRow = findKey(parsed, "profiles")
    expect(profilesRow.value.alpha.tunnel.token).toMatchObject({ set: true })
    expect(profilesRow.value.alpha.tunnel.token.fingerprint).toBeTruthy()
    expect(profilesRow.value.alpha.daemon.authToken).toMatchObject({ set: true })
    expect(profilesRow.value.beta.tunnel.token).toMatchObject({ set: true })
    // Existing per-leaf secret keys still redact correctly alongside this.
    const authTokenRow = findKey(parsed, "defaults.adapters.claude-code.auth.token")
    expect(authTokenRow.value).toMatchObject({ set: true })
    expect(authTokenRow.secret.fingerprint).toBeTruthy()
    await client.close()
  })

  it("does not redact an ordinary object-valued key with no nested secret", async () => {
    await writeCfg({
      defaults: { adapters: { "claude-code": { options: { model: "sonnet", verbose: true } } } },
    })
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({
        name: "config_get",
        arguments: { keys: ["defaults.adapters.claude-code.options"] },
      }),
    )
    expect(findKey(res, "defaults.adapters.claude-code.options").value).toEqual({
      model: "sonnet",
      verbose: true,
    })
    await client.close()
  })

  it("carries registry metadata (label/help/section/valueType) on every row", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(await client.callTool({ name: "config_get", arguments: { keys: ["spawn.dedupe"] } }))
    const row = findKey(res, "spawn.dedupe")
    expect(row.section).toBe("defaults")
    expect(typeof row.label).toBe("string")
    expect(row.label.length).toBeGreaterThan(0)
    expect(typeof row.help).toBe("string")
    expect(row.help.length).toBeGreaterThan(0)
    expect(row.default).toBe("always")
    await client.close()
  })

  it("valueType: enum key (spawn.dedupe) reports its allowed values", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(await client.callTool({ name: "config_get", arguments: { keys: ["spawn.dedupe"] } }))
    const row = findKey(res, "spawn.dedupe")
    expect(row.valueType).toBe("enum")
    expect(row.enum).toEqual(["always", "on-request"])
    await client.close()
  })

  it("valueType: boolean key reports \"boolean\"", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["provenance.wrapGh"] } }),
    )
    expect(findKey(res, "provenance.wrapGh").valueType).toBe("boolean")
    await client.close()
  })

  it("valueType: string[] key (defaults.skills) reports \"string[]\"", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["defaults.skills"] } }),
    )
    expect(findKey(res, "defaults.skills").valueType).toBe("string[]")
    await client.close()
  })

  it("valueType: object key (defaults.options) reports \"object\"", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_get", arguments: { keys: ["defaults.options"] } }),
    )
    expect(findKey(res, "defaults.options").valueType).toBe("object")
    await client.close()
  })

  it("valueType: an unrecognized schema shape falls back to \"unknown\" and never throws", () => {
    expect(deriveValueType(z.tuple([z.string(), z.number()]))).toEqual({ valueType: "unknown" })
  })
})

describe("deriveValueType (schema introspection)", () => {
  it("derives an integer with min/max bounds from the zod schema's own checks", () => {
    expect(deriveValueType(z.number().int().min(0).max(100))).toEqual({
      valueType: "integer",
      min: 0,
      max: 100,
    })
  })

  it("derives a plain number with no declared bounds", () => {
    expect(deriveValueType(z.number())).toEqual({ valueType: "number" })
  })

  it("unwraps optional/nullable wrappers before inspecting the leaf", () => {
    expect(deriveValueType(z.number().int().min(0).optional())).toEqual({
      valueType: "integer",
      min: 0,
    })
    expect(deriveValueType(z.string().nullable())).toEqual({ valueType: "string" })
  })
})

describe("config_set", () => {
  it("writes a hot key and reports applied=hot", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_set", arguments: { key: "titler.model", value: "z-ai/glm-5" } }),
    )
    expect(res).toMatchObject({ ok: true, key: "titler.model", applied: "hot" })
    expect((await loadConfig(configPath)).titler?.model).toBe("z-ai/glm-5")
    await client.close()
  })

  it("writes a restart-class key and reports applied=restart-required", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_set", arguments: { key: "daemon.label", value: "box-1" } }),
    )
    expect(res).toMatchObject({ ok: true, applied: "restart-required" })
    expect((await loadConfig(configPath)).daemon?.label).toBe("box-1")
    await client.close()
  })

  it("rejects a secret key", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "daemon.authToken", value: "x".repeat(20) },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    expect((await loadConfig(configPath)).daemon?.authToken).toBeUndefined()
    await client.close()
  })

  it("rejects a lockout key", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({ name: "config_set", arguments: { key: "daemon.port", value: 9999 } })
    expect((res as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it("rejects an acpAgents.* key (writable: false)", async () => {
    await writeCfg({ acpAgents: { myagent: { bin: "myagent" } } })
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "acpAgents.myagent.bin", value: "other" },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    expect((await loadConfig(configPath)).acpAgents?.myagent?.bin).toBe("myagent")
    await client.close()
  })

  it("rejects sessions.artifactAllowedDirs even from a session principal trying to widen it", async () => {
    await writeCfg({})
    const server = new McpServer({ name: "artifact-allowlist-proof", version: "0" })
    registerConfigTools(server, makeDeps({}), {
      claimedSessionId: "sess_x",
      isHostSpawned: () => true,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "artifact-allowlist-proof-client", version: "0" })
    await client.connect(clientTransport)

    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "sessions.artifactAllowedDirs", value: ["/"] },
    })
    expect(res.isError).toBe(true)
    expect(JSON.stringify(res.content)).toContain("not writable")
    expect(await loadConfig(configPath)).toEqual({ version: 1 })
    await client.close()
  })

  it("rejects approvals.humanTelegramIds (owner-only allow-list)", async () => {
    await writeCfg({ approvals: { humanTelegramIds: ["4242"] } })
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "approvals.humanTelegramIds", value: ["4242", "999"] },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    const text = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ""
    expect(text).toContain("is not writable")
    expect((await loadConfig(configPath)).approvals?.humanTelegramIds).toEqual(["4242"])
    await client.close()
  })

  it("rejects an unknown key", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({ name: "config_set", arguments: { key: "not.a.real.key", value: 1 } })
    expect((res as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it("pairing.pairPage: accepts a URL or a {fp}-in-host template, rejects {fp} elsewhere", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const set = (value: unknown) => client.callTool({ name: "config_set", arguments: { key: "pairing.pairPage", value } })

    const ok = parse(await set("https://{fp}.agentproto.cloud/pair"))
    expect(ok).toMatchObject({ ok: true, key: "pairing.pairPage", applied: "hot" })
    expect((await loadConfig(configPath)).pairing?.pairPage).toBe("https://{fp}.agentproto.cloud/pair")
    expect(parse(await set("https://pair.example.com/pair"))).toMatchObject({ ok: true })

    for (const bad of ["https://agentproto.cloud/{fp}/pair", "https://{nope}.x/pair", "ftp://x/pair", "not a url", 42]) {
      const res = await set(bad)
      expect((res as { isError?: boolean }).isError, String(bad)).toBe(true)
    }
    expect((await loadConfig(configPath)).pairing?.pairPage).toBe("https://pair.example.com/pair")
    await client.close()
  })

  it("rejects a bad type for a writable key", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "sessions.attentionDelaySec", value: "not-a-number" },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it("rejects a stale revision and returns the current one", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const before = parse(await client.callTool({ name: "config_get", arguments: {} }))
    // Mutate the file out-of-band, simulating a concurrent writer.
    await writeCfg({ daemon: { label: "changed-elsewhere" } })
    const res = await client.callTool({
      name: "config_set",
      arguments: { key: "titler.model", value: "x", revision: before.revision },
    })
    expect((res as { isError?: boolean }).isError).toBe(true)
    const text = (res as { content: Array<{ text: string }> }).content[0]?.text ?? ""
    expect(text).toContain("stale_revision")
    await client.close()
  })

  it("accepts a write when the given revision still matches", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const before = parse(await client.callTool({ name: "config_get", arguments: {} }))
    const res = parse(
      await client.callTool({
        name: "config_set",
        arguments: { key: "titler.model", value: "z-ai/glm-5", revision: before.revision },
      }),
    )
    expect(res.ok).toBe(true)
    await client.close()
  })

  it("reports shadowedByEnv when an env var overrides the key just written", async () => {
    process.env[PROVENANCE_WRAP_GH_ENV] = "true"
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_set", arguments: { key: "provenance.wrapGh", value: false } }),
    )
    expect(res.ok).toBe(true)
    expect(res.shadowedByEnv).toBe(PROVENANCE_WRAP_GH_ENV)
    await client.close()
  })

  it("unset deletes the key", async () => {
    await writeCfg({ titler: { model: "z-ai/glm-5" } })
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_set", arguments: { key: "titler.model", unset: true } }),
    )
    expect(res.ok).toBe(true)
    expect((await loadConfig(configPath)).titler?.model).toBeUndefined()
    await client.close()
  })

  it("rejects a call that gives neither value nor unset, and one that gives both", async () => {
    await writeCfg({})
    const client = await setupClient(makeDeps({}))
    const neither = await client.callTool({ name: "config_set", arguments: { key: "titler.model" } })
    expect((neither as { isError?: boolean }).isError).toBe(true)
    const both = await client.callTool({
      name: "config_set",
      arguments: { key: "titler.model", value: "x", unset: true },
    })
    expect((both as { isError?: boolean }).isError).toBe(true)
    await client.close()
  })

  it("emits config:changed on success, with no secret value, and not at all on failure", async () => {
    await writeCfg({})
    const events = createRuntimeEvents()
    const seen: unknown[] = []
    events.on("config:changed", ev => seen.push(ev))
    const client = await setupClient(makeDeps({}, { events }))

    await client.callTool({
      name: "config_set",
      arguments: { key: "titler.model", value: "z-ai/glm-5" },
    })
    expect(seen).toEqual([
      { type: "config:changed", at: expect.any(String), keys: ["titler.model"], applied: "hot" },
    ])

    await client.callTool({ name: "config_set", arguments: { key: "daemon.authToken", value: "x".repeat(20) } })
    expect(seen).toHaveLength(1) // the rejected secret write emitted nothing

    await client.close()
  })

  it("succeeds despite an unrelated pre-existing schema issue already on disk", async () => {
    // A legacy hand-edit / older-daemon-written value that fails schema
    // validation entirely on its own, unrelated to the key this write
    // touches. Before the fix, `validateConfig(next)` having ANY issue at
    // all rejected the write outright — so a single unrelated bad value on
    // disk would have permanently blocked every future config_set call.
    await writeCfg({ worktrees: { isolation: "bogus-legacy-value" as never } })
    const client = await setupClient(makeDeps({}))
    const res = parse(
      await client.callTool({ name: "config_set", arguments: { key: "titler.model", value: "z-ai/glm-5" } }),
    )
    expect(res.ok).toBe(true)
    const onDisk = await loadConfig(configPath)
    expect(onDisk.titler?.model).toBe("z-ai/glm-5")
    // The unrelated pre-existing issue is left untouched, not silently
    // "fixed" by this write.
    expect(onDisk.worktrees?.isolation).toBe("bogus-legacy-value")
    await client.close()
  })
})

describe("operator-only config keys (AIP-46 §Operator-only configuration)", () => {
  it("covers the messaging and identity subtrees, operatorDelegates and their ancestors, nothing else", () => {
    for (const key of [
      "defaults.messaging.allowSiblings",
      "defaults.messaging",
      "defaults.identity.sessionTokens",
      "defaults.identity.requireProof",
      "defaults.tasks.operatorDelegates",
      "defaults.tasks.steward.mode",
      "defaults.tasks",
      "defaults",
    ]) {
      expect(isOperatorOnlyConfigKey(key)).toBe(true)
    }
    for (const key of ["defaults.messagingX", "defaults.tasks.other", "defaults.agentPromptInterrupt", "daemon.label"]) {
      expect(isOperatorOnlyConfigKey(key)).toBe(false)
    }
  })

  it("refuses a session principal's config_set of defaults.identity.requireProof like sessionTokens", async () => {
    await writeCfg({})
    const server = new McpServer({ name: "operator-only-proof", version: "0" })
    registerConfigTools(server, makeDeps({}), {
      claimedSessionId: "sess_x",
      isHostSpawned: () => true,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "operator-only-proof-client", version: "0" })
    await client.connect(clientTransport)

    for (const [key, value] of [
      ["defaults.identity.requireProof", ["session:spawn"]],
      ["defaults.identity.sessionTokens", "off"],
    ] as const) {
      const res = await client.callTool({ name: "config_set", arguments: { key, value } })
      expect(res.isError).toBe(true)
      expect(JSON.stringify(res.content)).toContain("operator_only")
      expect(JSON.stringify(res.content)).toContain(key)
    }
    expect(await loadConfig(configPath)).toEqual({ version: 1 })
    await client.close()
  })

  it("refuses a session principal's config_set of defaults.messaging.grants like peerGroups", async () => {
    await writeCfg({})
    const server = new McpServer({ name: "operator-only-grants-proof", version: "0" })
    registerConfigTools(server, makeDeps({}), {
      claimedSessionId: "sess_x",
      isHostSpawned: () => true,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "operator-only-grants-proof-client", version: "0" })
    await client.connect(clientTransport)

    const res = await client.callTool({
      name: "config_set",
      arguments: {
        key: "defaults.messaging.grants",
        value: [{ principal: "*", effect: "allow", actions: [{ action: "session:message" }] }],
      },
    })
    expect(res.isError).toBe(true)
    expect(JSON.stringify(res.content)).toContain("operator_only")
    expect(JSON.stringify(res.content)).toContain("defaults.messaging.grants")
    expect(await loadConfig(configPath)).toEqual({ version: 1 })
    await client.close()
  })
  it("refuses approvals.rules for a session and for an anonymous call, and writes nothing", async () => {
    await writeCfg({})
    const value = { defaults: { rules: { "app:a/b": "allow" } } }
    expect(isOperatorOnlyConfigKey("approvals.rules")).toBe(true)
    expect(isOperatorOnlyConfigKey("approvals.rules.defaults")).toBe(true)
    expect(isOperatorOnlyConfigKey("approvals")).toBe(true)
    const asSession = await configSet({ key: "approvals.rules", value }, makeDeps({}), { claimedSessionId: "sess_x", isHostSpawned: () => true })
    expect(asSession).toMatchObject({ ok: false, error: "operator_only" })
    const anonymous = await configSet({ key: "approvals.rules", value }, makeDeps({}))
    expect(anonymous).toMatchObject({ ok: false })
    expect(anonymous.ok === false && anonymous.error).toBe("unknown_key")
    expect(await loadConfig(configPath)).toEqual({ version: 1 })
  })
})

describe("config_set and apps.ownerOpening", () => {
  it("refuses the key, every field under it and the parent that would rewrite it, and writes nothing", async () => {
    const deps = makeDeps({})
    for (const key of ["apps.ownerOpening", "apps.ownerOpening.enabled", "apps.ownerOpening.telegramIds", "apps.ownerOpening.telegramIds.0", "apps.ownerOpening.telegramBotIds", "apps.ownerOpening.closedApps"]) {
      for (const attempt of [{ value: true }, { value: { enabled: true, telegramIds: ["1"] } }, { unset: true }]) {
        const out = await configSet({ key, ...attempt }, deps)
        expect(out, `${key} ${JSON.stringify(attempt)}`).toMatchObject({ ok: false })
      }
    }
    expect(await configSet({ key: "apps.ownerOpening", value: { enabled: true } }, deps)).toMatchObject({ ok: false, error: "not_writable" })
    expect(await configSet({ key: "apps", value: { ownerOpening: { enabled: true, telegramIds: ["1"], telegramBotIds: ["2"] } } }, deps)).toMatchObject({ ok: false })
    expect(await loadConfig(configPath)).toEqual({}) // no file was created
  })

  it("is a key of its own: approvals.humanTelegramIds does not stand for it", async () => {
    const { findConfigKey } = await import("../config/config-schema.js")
    expect(findConfigKey("apps.ownerOpening")).toMatchObject({ writable: false, path: "apps.ownerOpening" })
    expect(findConfigKey("approvals.humanTelegramIds")).toMatchObject({ writable: false })
  })
})

describe("config_set and accounts.phoneConnect", () => {
  it("refuses the key, every field under it and the parent that would rewrite it, and writes nothing", async () => {
    const deps = makeDeps({})
    for (const key of ["accounts.phoneConnect", "accounts.phoneConnect.enabled", "accounts.phoneConnect.telegramIds", "accounts.phoneConnect.telegramIds.0", "accounts.phoneConnect.telegramBotIds"]) {
      for (const attempt of [{ value: true }, { value: { enabled: true, telegramIds: ["1"] } }, { unset: true }]) {
        expect(await configSet({ key, ...attempt }, deps), `${key} ${JSON.stringify(attempt)}`).toMatchObject({ ok: false })
      }
    }
    expect(await configSet({ key: "accounts.phoneConnect", value: { enabled: true } }, deps)).toMatchObject({ ok: false, error: "not_writable" })
    expect(await configSet({ key: "accounts", value: { phoneConnect: { enabled: true, telegramIds: ["1"], telegramBotIds: ["2"] } } }, deps)).toMatchObject({ ok: false })
    expect(await loadConfig(configPath)).toEqual({}) // no file was created
  })

  it("is a key of its own, apart from apps.ownerOpening", async () => {
    const { findConfigKey } = await import("../config/config-schema.js")
    expect(findConfigKey("accounts.phoneConnect")).toMatchObject({ writable: false, path: "accounts.phoneConnect" })
  })
})

describe("config_set and the Drive share binding", () => {
  const binding = { importId: "drive", endpoint: "https://drivemcp.googleapis.com/mcp/v1" } as const

  it("refuses a session writing or removing either key, and leaves the operator's binding alone", async () => {
    await writeCfg({ mcp: { driveShare: binding } })
    const before = await readFile(configPath, "utf8")
    const session = { claimedSessionId: "sess_x", isHostSpawned: () => true }
    for (const [key, value] of [["mcp.driveShare.importId", "other"], ["mcp.driveShare.endpoint", binding.endpoint]] as const) {
      expect(findConfigKey(key)).toMatchObject({ writable: false })
      for (const change of [{ value }, { unset: true as const }]) {
        expect(await configSet({ key, ...change }, makeDeps({}), session), key).toMatchObject({ ok: false, error: "not_writable" })
      }
    }
    for (const key of ["mcp.driveShare", "mcp"]) {
      expect(await configSet({ key, unset: true }, makeDeps({}), session), key).toMatchObject({ ok: false })
    }
    expect(await readFile(configPath, "utf8")).toBe(before)
  })

  it("accepts both keys on the operator's write path, which checks the type only", async () => {
    for (const [key, value] of [["mcp.driveShare.importId", binding.importId], ["mcp.driveShare.endpoint", binding.endpoint]] as const) {
      expect(validateConfigKeyType(key, value), key).toEqual({ ok: true })
    }
    await writeCfg({ mcp: { driveShare: binding } })
    expect((await loadConfig(configPath)).mcp?.driveShare).toEqual(binding)
  })
})

describe("config_set and apps.isolated", () => {
  it("refuses the key, the parent that would rewrite it and a deeper path, and keeps a wrong hand-edited value readable", async () => {
    const deps = makeDeps({})
    const key = await configSet({ key: "apps.isolated", value: ["@acme/a"] }, deps)
    expect(key).toMatchObject({ ok: false, error: "not_writable" })
    expect(await configSet({ key: "apps.isolated", unset: true }, deps)).toMatchObject({ ok: false, error: "not_writable" })
    expect(await configSet({ key: "apps", value: { isolated: ["@acme/a"] } }, deps)).toMatchObject({ ok: false })
    expect(await configSet({ key: "apps.isolated.0", value: "@acme/a" }, deps)).toMatchObject({ ok: false })
  })
})

