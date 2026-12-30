/**
 * How many per-session files one ordinary call touches on a large store.
 *
 * A store holds one directory per session ever run, and a busy host keeps six
 * figures of them. A lookup that reads every directory's sidecar costs tens of
 * seconds on such a store, so the hot paths (a `q` that matches nothing live,
 * a search, a conversation read by session or by label) must stay bounded by
 * what they return, not by the size of the store, once the store has been
 * read once.
 *
 * Hermetic: a temp store of a few thousand directories, a registry pointed at
 * it, and a spy on every `fs/promises` call that names a file inside one
 * session directory.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as fsp from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { COLD_TTL_MS, coldSessionRows, markSessionForgotten, resetColdSessionCache } from "../cold-list.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions.js"
import { registerSessionTools } from "../../session-tools.js"
import { handleConversationTurns } from "../../http/conversation-turns-route.js"

vi.mock("node:fs/promises", { spy: true })

const STORE_SIZE = 3_000
/** Generous: a bounded call touches a handful of files, a scan thousands. */
const MAX_TOUCHES = 25

let tmp: string
let store: string
let reg: SessionsRegistry

const at = (i: number): string => new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString()

function writeStore(): void {
  for (let i = 0; i < STORE_SIZE; i++) {
    const id = `sess_${String(i).padStart(5, "0")}`
    const dir = join(store, id)
    mkdirSync(dir, { recursive: true })
    const label = i === 1234 ? "needle-label" : `label-${i % 50}`
    writeFileSync(
      join(dir, "events.jsonl"),
      JSON.stringify({ seq: 1, ts: at(i), sessionId: id, kind: "user-prompt", text: `prompt ${i}` }) + "\n",
    )
    // One directory in 30 has no sidecar, like a session that died before its first write.
    if (i % 30 === 7) continue
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: at(i), lastActivityAt: at(i), label }),
    )
  }
}

/** Every fs/promises call naming a path inside one session directory. */
function sessionFileTouches(): number {
  let n = 0
  for (const fn of [fsp.readFile, fsp.stat, fsp.access, fsp.open, fsp.readdir, fsp.lstat]) {
    for (const [arg] of vi.mocked(fn).mock.calls) {
      if (typeof arg !== "string") continue
      const rel = relative(store, arg)
      if (!rel.startsWith("..") && rel.split(sep).length >= 2) n++
    }
  }
  return n
}

function clearTouches(): void {
  for (const fn of [fsp.readFile, fsp.stat, fsp.access, fsp.open, fsp.readdir, fsp.lstat]) vi.mocked(fn).mockClear()
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const server = new McpServer({ name: "t", version: "0" })
  registerSessionTools(server, { registry: reg, workspace: tmp })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  const client = new Client({ name: "t-client", version: "0" })
  await client.connect(c)
  try {
    const result = await client.callTool({ name, arguments: args })
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
  } finally {
    await client.close()
  }
}

const turns = (q: Record<string, string>) => handleConversationTurns(reg, new URLSearchParams(q))

/** The next call is made after the cold cache window: a real caller's next poll. */
function afterCacheWindow(): void {
  vi.setSystemTime(Date.now() + COLD_TTL_MS + 1_000)
  clearTouches()
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cold-store-reads-"))
  store = join(tmp, "sessions")
  mkdirSync(store, { recursive: true })
  writeStore()
  resetColdSessionCache()
  vi.useFakeTimers({ toFake: ["Date"] })
  reg = createSessionsRegistry({ persistPath: join(tmp, "sessions.json"), transcriptDir: store })
})

afterEach(async () => {
  await reg.shutdown()
  vi.useRealTimers()
  resetColdSessionCache()
  rmSync(tmp, { recursive: true, force: true })
})

describe("cold reads on a large store", () => {
  it("a q that matches nothing live finds the past session without reading every sidecar", async () => {
    // First call on this store: reading it once is allowed.
    await callTool("session_list", { q: "label-3" })

    afterCacheWindow()
    const body = await callTool("session_list", { q: "needle" })
    const touched = sessionFileTouches()
    expect((body.sessions as Array<{ id: string }>).map(s => s.id)).toEqual(["sess_01234"])
    expect(touched).toBeLessThanOrEqual(MAX_TOUCHES)

    afterCacheWindow()
    const search = await callTool("session_search", { query: "needle" })
    expect((search.sessions as Array<{ id: string }>).map(s => s.id)).toEqual(["sess_01234"])
    expect(sessionFileTouches()).toBeLessThanOrEqual(MAX_TOUCHES)
  })

  it("a conversation read by session id reads that session only", async () => {
    await turns({ label: "label-3" })

    afterCacheWindow()
    const out = await turns({ sessionId: "sess_02000" })
    const touched = sessionFileTouches()
    expect(out.status).toBe(200)
    expect((out.body as { sessions: string[] }).sessions).toEqual(["sess_02000"])
    expect(touched).toBeLessThanOrEqual(MAX_TOUCHES)

    afterCacheWindow()
    expect((await turns({ sessionId: "sess_nope" })).status).toBe(404)
    expect(sessionFileTouches()).toBeLessThanOrEqual(MAX_TOUCHES)
  })

  it("a conversation read by label touches the sessions of that label only", async () => {
    await turns({ label: "label-3" })

    afterCacheWindow()
    const out = await turns({ label: "needle-label" })
    expect((out.body as { sessions: string[] }).sessions).toEqual(["sess_01234"])
    expect(sessionFileTouches()).toBeLessThanOrEqual(MAX_TOUCHES)
  })

  it("keeps a forgotten session hidden and a new directory visible, still without a scan", async () => {
    await coldSessionRows(store)

    markSessionForgotten("sess_01234", store)
    const id = "sess_late"
    mkdirSync(join(store, id))
    writeFileSync(
      join(store, id, "index.json"),
      JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: at(9_999), label: "late-label" }),
    )

    afterCacheWindow()
    const rows = await coldSessionRows(store)
    expect(rows.some(r => r.id === "sess_01234")).toBe(false)
    expect(rows.find(r => r.id === id)?.label).toBe("late-label")
    expect(rows).toHaveLength(STORE_SIZE)
    expect(sessionFileTouches()).toBeLessThanOrEqual(MAX_TOUCHES)
  })
})
