/**
 * `defaults.tasks.steward.*`: the zod schema, the documented keys, the
 * operator-only write policy and the resolver; plus the `task_steward_status` tool.
 */

import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { CONFIG_KEYS, agentprotoConfigSchema } from "../config/config-schema.js"
import { isOperatorOnlyConfigKey } from "../config/config-tools.js"
import { resolveTaskStewardConfig } from "../config/task-steward-config.js"
import { FOLLOW_EVENTS } from "../orchestration/session-follow-store.js"
import { attachTaskSteward, loadTaskStewardConfig } from "../orchestration/task-steward.js"
import type { TaskStewardHandle } from "../orchestration/task-steward.js"
import { registerTaskTools } from "../orchestration/task-tools.js"
import type { TaskLedger } from "../orchestration/task-ledger.js"

describe("defaults.tasks.steward config", () => {
  it("exposes its keys in CONFIG_KEYS with their defaults", () => {
    const byPath = new Map(CONFIG_KEYS.map(k => [k.path, k]))
    expect(byPath.get("defaults.tasks.steward.mode")).toMatchObject({ default: "dry-run", writable: true, apply: "hot" })
    expect(byPath.get("defaults.tasks.steward.excludeBoards")).toMatchObject({ default: [] })
    expect(byPath.get("defaults.tasks.steward.digestWindowMs")).toMatchObject({ default: 600_000 })
    expect(byPath.get("defaults.tasks.steward.staleDays")).toMatchObject({ default: 14, writable: true, apply: "hot" })
    expect(byPath.get("defaults.tasks.steward.closeAfterFlagDays")).toMatchObject({ default: 7, writable: true, apply: "hot" })
    expect(byPath.get("defaults.tasks.steward.treeQuietDays")).toMatchObject({ default: 3, writable: true, apply: "hot" })
    expect(byPath.get("defaults.tasks.steward.orphanBoard")).toMatchObject({ writable: true, apply: "hot" })
    expect(byPath.get("defaults.tasks.steward.orphanBoard")?.default).toBeUndefined()
  })

  it("is accepted by the config schema and validates its fields", () => {
    const ok = agentprotoConfigSchema.safeParse({
      defaults: { tasks: { steward: { mode: "apply", excludeBoards: ["ws:x"], digestWindowMs: 60_000, staleDays: 10, closeAfterFlagDays: 5, treeQuietDays: 2, orphanBoard: "ws:orphans" } } },
    })
    expect(ok.success).toBe(true)
    for (const bad of [{ mode: "yes" }, { excludeBoards: "ws:x" }, { digestWindowMs: 5 }, { staleDays: 0 }, { treeQuietDays: 1.5 }, { orphanBoard: "" }]) {
      expect(agentprotoConfigSchema.safeParse({ defaults: { tasks: { steward: bad } } }).success).toBe(false)
    }
    // operatorDelegates survives next to it
    expect(agentprotoConfigSchema.safeParse({ defaults: { tasks: { operatorDelegates: ["a"], steward: {} } } }).success).toBe(true)
  })

  it("can only be written by the operator", () => {
    expect(isOperatorOnlyConfigKey("defaults.tasks.steward.mode")).toBe(true)
    expect(isOperatorOnlyConfigKey("defaults.tasks.steward")).toBe(true)
  })

  it("resolves to dry-run with a 10 minute window by default, and ignores a bad value", () => {
    expect(resolveTaskStewardConfig(undefined)).toEqual({ mode: "dry-run", excludeBoards: [], digestWindowMs: 600_000, staleDays: 14, closeAfterFlagDays: 7, treeQuietDays: 3 })
    expect(resolveTaskStewardConfig({ mode: "apply", excludeBoards: ["b"], digestWindowMs: 5_000, staleDays: 30, orphanBoard: "ws:o" })).toEqual({
      mode: "apply", excludeBoards: ["b"], digestWindowMs: 5_000, staleDays: 30, closeAfterFlagDays: 7, treeQuietDays: 3, orphanBoard: "ws:o",
    })
    expect(resolveTaskStewardConfig({ mode: "bogus" as never }).mode).toBe("dry-run")
  })

  it("reads the config per pass and falls back to dry-run when it cannot", async () => {
    expect((await loadTaskStewardConfig(async () => ({ defaults: { tasks: { steward: { mode: "apply" } } } }))).mode).toBe("apply")
    expect((await loadTaskStewardConfig(async () => { throw new Error("unreadable") })).mode).toBe("dry-run")
  })

  it("a follow can ask for the digest event kind", () => {
    expect(FOLLOW_EVENTS).toContain("task-digest")
  })
})

describe("task_steward_status", () => {
  const steward = {
    status: async (limit?: number) => ({ mode: "dry-run", counters: {}, journal: [], limit }),
  } as unknown as TaskStewardHandle

  async function call(opts: { ledger?: object; operator: boolean; limit?: number }) {
    const server = new McpServer({ name: "t", version: "0" })
    registerTaskTools(server, {
      ...(opts.ledger ? { ledger: opts.ledger as TaskLedger } : {}),
      ...(opts.operator ? {} : { callerSessionId: "sess_a" }),
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "c", version: "0" })
    await Promise.all([server.connect(a), client.connect(b)])
    const res = (await client.callTool({ name: "task_steward_status", arguments: opts.limit !== undefined ? { limit: opts.limit } : {} })) as {
      content: Array<{ text: string }>
    }
    await client.close()
    return JSON.parse(res.content[0]!.text) as Record<string, unknown>
  }

  it("answers the operator with the steward's status", async () => {
    const ledger = {}
    attachTaskSteward(ledger, steward)
    expect(await call({ ledger, operator: true, limit: 3 })).toMatchObject({ mode: "dry-run", limit: 3 })
  })

  it("refuses a plain session and answers when no steward runs", async () => {
    const ledger = {}
    attachTaskSteward(ledger, steward)
    expect(await call({ ledger, operator: false })).toEqual({ error: "operator only" })
    expect(await call({ ledger: {}, operator: true })).toEqual({ error: "task steward not running" })
  })
})
