/**
 * Surface contract for the `usage_rollup` MCP tool's `type` dimension: the
 * handler really returns `byType`, and `groupBy` really prunes the axes the
 * caller did not ask for. Nothing below reaches into the reducer — the tool is
 * driven through a real MCP client, so this is the contract a caller sees.
 */

import { afterEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerSessionTools } from "../session-tools.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { UsageSnapshotRecord } from "../accounts/usage-rollup.js"

type DescStub = {
  id: string
  kind: string
  harness?: string
  origin?: string
}

const tmpDirs: string[] = []

/** Only `list()`, `readUsageSnapshots()` and `transcriptBaseDir` are touched by
 *  the collector; the cast keeps the test off the rest of the (large) registry
 *  surface. The rollup reads only sessions whose transcript was modified inside
 *  the window, so each descriptor gets an `events.jsonl` in a temp base dir,
 *  last modified `ageMs[id]` ago (default: just now). */
function fakeRegistry(
  descriptors: DescStub[],
  snapshots: Record<string, UsageSnapshotRecord[]>,
  ageMs: Record<string, number> = {},
): SessionsRegistry {
  const base = mkdtempSync(join(tmpdir(), "usage-rollup-tool-"))
  tmpDirs.push(base)
  for (const d of descriptors) {
    mkdirSync(join(base, d.id), { recursive: true })
    const events = join(base, d.id, "events.jsonl")
    writeFileSync(events, "")
    const when = new Date(Date.now() - (ageMs[d.id] ?? 0))
    utimesSync(events, when, when)
  }
  return {
    list: () => descriptors,
    readUsageSnapshots: async (id: string) => snapshots[id] ?? [],
    transcriptBaseDir: base,
  } as unknown as SessionsRegistry
}

/** A snapshot inside every window this suite asks for. */
function snap(iso: string): UsageSnapshotRecord {
  return { ts: iso, costUsd: 0.25, tokensIn: 100, tokensOut: 40, source: "computed" }
}

describe("usage_rollup tool, type dimension", () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (closers.length) await closers.pop()!()
    while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  })

  async function callUsageRollup(
    registry: SessionsRegistry,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { server } = await createMcpServer({ specs: [], name: "test", version: "0" })
    registerSessionTools(server, { registry, workspace: process.cwd() } as never)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test-client", version: "0" })
    await client.connect(clientTransport)
    closers.push(() => client.close())

    const res = (await client.callTool({ name: "usage_rollup", arguments: args })) as {
      content: Array<{ type: string; text: string }>
    }
    const text = res.content[0]?.text
    expect(text).toBeTypeOf("string")
    return JSON.parse(text!) as Record<string, unknown>
  }

  it("returns byType and prunes the axes groupBy did not ask for", async () => {
    const now = new Date().toISOString()
    const registry = fakeRegistry(
      [
        { id: "s-ci", kind: "agent-cli", harness: "codex", origin: "ci:pr-review" },
        { id: "s-local", kind: "agent-cli", harness: "codex", origin: "cli" },
      ],
      { "s-ci": [snap(now)], "s-local": [snap(now)] },
    )

    const result = await callUsageRollup(registry, { window: "7d", groupBy: ["type"] })

    expect(result.window).toBe("7d")
    expect(result.total).toBeDefined()
    // `byType` is the requested axis and partitions the total: one ci session,
    // one local one, both at $0.25.
    expect(result.byType).toEqual([
      { type: "ci", spentUsd: 0.25, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 },
      { type: "local", spentUsd: 0.25, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 },
    ])
    // The other three axes are elided, not emptied.
    expect(result).not.toHaveProperty("byProfile")
    expect(result).not.toHaveProperty("byModel")
    expect(result).not.toHaveProperty("byHarness")
  })

  it("returns byType alongside the other axes when groupBy is omitted", async () => {
    const now = new Date().toISOString()
    const registry = fakeRegistry(
      [{ id: "s-ci", kind: "agent-cli", harness: "codex", origin: "CI:pr-review" }],
      { "s-ci": [snap(now)] },
    )

    const result = await callUsageRollup(registry, { window: "7d" })

    for (const axis of ["byProfile", "byModel", "byHarness", "byType"]) {
      expect(result).toHaveProperty(axis)
    }
    expect(result.byType).toEqual([
      { type: "ci", spentUsd: 0.25, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 },
    ])
  })

  it("ignores a session whose transcript predates the window (sinceMs path)", async () => {
    const now = new Date().toISOString()
    const registry = fakeRegistry(
      [
        { id: "s-fresh", kind: "agent-cli", harness: "codex", origin: "cli" },
        { id: "s-stale", kind: "agent-cli", harness: "codex", origin: "cli" },
      ],
      { "s-fresh": [snap(now)], "s-stale": [snap(now)] },
      { "s-stale": 30 * 24 * 3_600_000 },
    )

    const result = await callUsageRollup(registry, { window: "7d", groupBy: ["type"] })

    expect(result.byType).toEqual([
      { type: "local", spentUsd: 0.25, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 },
    ])
  })

  it("returns byDay only when groupBy asks for day", async () => {
    const now = new Date().toISOString()
    const registry = fakeRegistry(
      [{ id: "s-1", kind: "agent-cli", harness: "codex", origin: "cli" }],
      { "s-1": [snap(now)] },
    )

    const withDay = await callUsageRollup(registry, { window: "7d", groupBy: ["day"] })
    expect(withDay.byDay).toEqual([
      { day: now.slice(0, 10), spentUsd: 0.25, tokensIn: 100, tokensOut: 40, unpricedTokens: 0 },
    ])
    expect(withDay).not.toHaveProperty("byType")

    expect(await callUsageRollup(registry, { window: "7d", groupBy: ["type"] })).not.toHaveProperty("byDay")
    expect(await callUsageRollup(registry, { window: "7d" })).not.toHaveProperty("byDay")
  })
})
