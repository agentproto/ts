/**
 * Unit tests for daemon_health MCP tool.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerDaemonHealthTools } from "../daemon-health-tools.js"
import { withDeferredTools } from "../tools/deferred-tools.js"

async function buildHarness(
  workspace: string,
  registered: readonly string[],
  startedAt: number,
  deferred = false,
  resumeSessionsOnBoot = false,
  idleReapAfterMs = 0,
  extra: Partial<Parameters<typeof registerDaemonHealthTools>[1]> = {},
): Promise<{ client: Client; close: () => Promise<void> }> {
  const { server: rawServer } = await createMcpServer({
    specs: [],
    name: "test",
    version: "0",
  })
  const server = deferred
    ? withDeferredTools(rawServer, { alwaysOn: new Set(["daemon_health"]) })
    : rawServer
  registerDaemonHealthTools(server, {
    workspace,
    registered,
    startedAt,
    resumeSessionsOnBoot,
    idleReapAfterMs,
    ...extra,
  })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0" })
  await client.connect(clientTransport)

  return { client, close: () => client.close() }
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content
  return content?.[0]?.text ?? "{}"
}

describe("daemon_health", () => {
  let workspace: string
  let startedAt: number

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "daemon-health-test-"))
    startedAt = Date.now() - 1234
  })

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true })
  })

  it("lists as daemon_health", async () => {
    const { client, close } = await buildHarness(workspace, ["foo"], startedAt)
    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).toContain("daemon_health")
    await close()
  })

  it("reports the persisted state-dir instanceId", async () => {
    const prev = process.env.AGENTPROTO_HOME
    const home = mkdtempSync(join(tmpdir(), "daemon-health-home-"))
    process.env.AGENTPROTO_HOME = home
    try {
      const { client, close } = await buildHarness(workspace, [], startedAt)
      const body = JSON.parse(textOf(await client.callTool({ name: "daemon_health", arguments: {} })))
      expect(typeof body.instanceId).toBe("string")
      expect((body.instanceId as string).length).toBeGreaterThan(0)
      await close()
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("returns ok, alive, workspace, registered, and a non-negative uptimeMs", async () => {
    const registered = ["spec-a", "spec-b"]
    const { client, close } = await buildHarness(workspace, registered, startedAt)

    const before = Date.now()
    const result = await client.callTool({ name: "daemon_health", arguments: {} })
    const after = Date.now()

    expect(result.isError).toBeFalsy()
    const body = JSON.parse(textOf(result))
    expect(body).toMatchObject({
      alive: true,
      status: "ok",
      workspace,
      registered,
    })
    expect(body.uptimeMs).toBeGreaterThanOrEqual(before - startedAt)
    expect(body.uptimeMs).toBeLessThanOrEqual(after - startedAt)

    await close()
  })

  it("reports app-registry issues instead of throwing, and [] when clean", async () => {
    const clean = await buildHarness(workspace, [], startedAt)
    expect(JSON.parse(textOf(await clean.client.callTool({ name: "daemon_health", arguments: {} }))).appRegistryIssues).toEqual([])
    await clean.close()

    const issues = [{ kind: "incomplete", appId: "@t/bare", dir: "/x", problems: ["missing workflows"] }]
    const bad = await buildHarness(workspace, [], startedAt, false, false, 0, { appRegistryIssues: () => issues })
    const body = JSON.parse(textOf(await bad.client.callTool({ name: "daemon_health", arguments: {} })))
    expect(body.alive).toBe(true)
    expect(body.appRegistryIssues).toEqual(issues)
    await bad.close()
  })

  it("reports paused cron jobs with their reasons, and a zero count when none", async () => {
    const clean = await buildHarness(workspace, [], startedAt)
    expect(JSON.parse(textOf(await clean.client.callTool({ name: "daemon_health", arguments: {} }))).cron).toEqual({ paused: 0, pausedJobs: [] })
    await clean.close()

    const pausedJobs = [{ id: "job_1", label: "autonomie-supervisor-15min", pausedReason: "auto-paused after 2 consecutive non-productive runs (last outcome: errored)" }]
    const h = await buildHarness(workspace, [], startedAt, false, false, 0, { pausedCronJobs: () => pausedJobs })
    const body = JSON.parse(textOf(await h.client.callTool({ name: "daemon_health", arguments: {} })))
    expect(body.cron).toEqual({ paused: 1, pausedJobs })
    await h.close()
  })

  it("reports the app-data backup freshness when the hook is wired, and omits it when not", async () => {
    const bare = await buildHarness(workspace, [], startedAt)
    expect(JSON.parse(textOf(await bare.client.callTool({ name: "daemon_health", arguments: {} }))).appBackup).toBeUndefined()
    await bare.close()

    const status = { configured: true, stale: true, lastSuccessAt: null, lastAttemptAt: null, lastError: null, maxAgeMs: 3_600_000, frequencyMs: 1_800_000 }
    const h = await buildHarness(workspace, [], startedAt, false, false, 0, { appBackup: () => status })
    const body = JSON.parse(textOf(await h.client.callTool({ name: "daemon_health", arguments: {} })))
    expect(body.appBackup).toEqual(status)
    await h.close()
  })

  it("reports app-registry self-heals apart from issues, so a healed registry has no issues", async () => {
    const repairs = [{ kind: "dir-repointed", appId: "@t/fx", from: "/wt/fx", to: "/main/fx", at: "2026-11-01T00:00:00.000Z" }]
    const h = await buildHarness(workspace, [], startedAt, false, false, 0, {
      appRegistryIssues: () => [],
      appRegistryRepairs: () => repairs,
    })
    const body = JSON.parse(textOf(await h.client.callTool({ name: "daemon_health", arguments: {} })))
    expect(body.appRegistryIssues).toEqual([])
    expect(body.appRegistryRepairs).toEqual(repairs)
    await h.close()
  })

  it("returns empty registered when no specs are registered", async () => {
    const { client, close } = await buildHarness(workspace, [], startedAt)
    const result = await client.callTool({ name: "daemon_health", arguments: {} })
    const body = JSON.parse(textOf(result))
    expect(body.registered).toEqual([])
    await close()
  })

  it("surfaces the effective resumeSessionsOnBoot knob (§5, PR-4)", async () => {
    const off = await buildHarness(workspace, ["x"], startedAt)
    const offBody = JSON.parse(
      textOf(await off.client.callTool({ name: "daemon_health", arguments: {} })),
    )
    expect(offBody.resumeSessionsOnBoot).toBe(false)
    await off.close()

    const on = await buildHarness(workspace, ["x"], startedAt, false, true)
    const onBody = JSON.parse(
      textOf(await on.client.callTool({ name: "daemon_health", arguments: {} })),
    )
    expect(onBody.resumeSessionsOnBoot).toBe(true)
    await on.close()
  })

  it("surfaces the effective idleReapAfterMs knob (PR-6)", async () => {
    const off = await buildHarness(workspace, ["x"], startedAt)
    const offBody = JSON.parse(
      textOf(await off.client.callTool({ name: "daemon_health", arguments: {} })),
    )
    expect(offBody.idleReapAfterMs).toBe(0)
    await off.close()

    const on = await buildHarness(workspace, ["x"], startedAt, false, false, 900_000)
    const onBody = JSON.parse(
      textOf(await on.client.callTool({ name: "daemon_health", arguments: {} })),
    )
    expect(onBody.idleReapAfterMs).toBe(900_000)
    await on.close()
  })

  it("remains visible when deferred tools hide the rest of the surface", async () => {
    const { client, close } = await buildHarness(workspace, ["foo"], startedAt, true)
    const { tools } = await client.listTools()
    expect(tools.map(t => t.name)).toContain("daemon_health")
    await close()
  })

  describe("the page-call counts (`appPageCalls`)", () => {
    const report = { version: 1 as const, since: "2026-12-24T00:00:00.000Z", rows: [], dropped: 0, totals: { same: 3, other: 0, unknown: 0, "non-browser": 0 } }
    const call = async (extra: Partial<Parameters<typeof registerDaemonHealthTools>[1]>, args: Record<string, unknown>) => {
      const { client, close } = await buildHarness(workspace, [], startedAt, false, false, 0, extra)
      const body = JSON.parse(textOf(await client.callTool({ name: "daemon_health", arguments: args }))) as Record<string, unknown>
      await close()
      return body
    }
    it("is not in the usual answer, and is not read unless asked for", async () => {
      let reads = 0
      const body = await call({ appPageCalls: async () => { reads += 1; return report } }, {})
      expect(body).not.toHaveProperty("appPageCalls")
      expect(reads).toBe(0)
    })
    it("is returned when asked for", async () => {
      expect((await call({ appPageCalls: async () => report }, { appPageCalls: true })).appPageCalls).toEqual(report)
    })
    it("is refused to an app call with no session, and is not even read", async () => {
      let reads = 0
      const body = await call({ appPageCalls: async () => { reads += 1; return report }, appPageCallsRefused: true }, { appPageCalls: true })
      expect(body.appPageCalls).toEqual({ refused: expect.stringContaining("app call") })
      expect(reads).toBe(0)
    })
    it("a read that fails does not fail the probe", async () => {
      const body = await call({ appPageCalls: async () => { throw new Error("disk") } }, { appPageCalls: true })
      expect(body.alive).toBe(true)
      expect(body.appPageCalls).toEqual({ unreadable: true })
    })
  })
})
