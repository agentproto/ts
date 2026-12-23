/** The bridge's last-known `tools/list` (`commands/mcp-bridge-tools-cache.ts`). */
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ListToolsResult } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CachedToolsList,
  MAX_CACHED_LISTS,
  createToolsCacheStore,
  isToolsListCacheable,
  toolsCacheDir,
  type ToolsCacheStore,
} from "../commands/mcp-bridge-tools-cache.js"

const URL_A = "http://127.0.0.1:18790/mcp?callerSessionId=claude-desktop"
const listOf = (...names: string[]): ListToolsResult => ({
  tools: names.map(name => ({ name, inputSchema: { type: "object" as const } })),
})

function memoryStore(initial?: ListToolsResult): ToolsCacheStore & { value?: ListToolsResult; writes: number } {
  return {
    value: initial,
    writes: 0,
    async read() {
      return this.value
    },
    async write(list) {
      this.writes += 1
      this.value = list
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 5))

describe("CachedToolsList", () => {
  it("serves the daemon's list, and stores it, when it answers in time", async () => {
    const store = memoryStore(listOf("old"))
    const onChanged = vi.fn()
    const tools = new CachedToolsList({ fetchLive: async () => listOf("new"), store, onChanged, log: () => {} })
    expect(await tools.list()).toEqual(listOf("new"))
    expect(store.value).toEqual(listOf("new"))
    expect(onChanged).not.toHaveBeenCalled()
  })

  it("serves the last known list when the daemon is slow, then announces a different one", async () => {
    const live = deferred<ListToolsResult>()
    const store = memoryStore(listOf("old"))
    const onChanged = vi.fn()
    const tools = new CachedToolsList({ fetchLive: () => live.promise, store, onChanged, log: () => {}, graceMs: 10 })
    expect(await tools.list()).toEqual(listOf("old"))
    expect(onChanged).not.toHaveBeenCalled()
    live.resolve(listOf("old", "new"))
    await flush()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(store.value).toEqual(listOf("old", "new"))
    // The connection loop reports the same list: no second announcement.
    tools.observe(listOf("old", "new"))
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("announces nothing when the late list is the one it served", async () => {
    const live = deferred<ListToolsResult>()
    const onChanged = vi.fn()
    const tools = new CachedToolsList({
      fetchLive: () => live.promise, store: memoryStore(listOf("a")), onChanged, log: () => {}, graceMs: 10,
    })
    await tools.list()
    live.resolve(listOf("a"))
    await flush()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it("serves the last known list when the daemon fails, and its error when there is none", async () => {
    const fetchLive = async (): Promise<ListToolsResult> => {
      throw new Error("daemon down")
    }
    const base = { fetchLive, onChanged: () => {}, log: () => {} }
    expect(await new CachedToolsList({ ...base, store: memoryStore(listOf("a")) }).list()).toEqual(listOf("a"))
    await expect(new CachedToolsList({ ...base, store: memoryStore() }).list()).rejects.toThrow("daemon down")
    await expect(new CachedToolsList(base).list()).rejects.toThrow("daemon down")
  })

  it("waits for the daemon past the grace delay when nothing is known", async () => {
    const live = deferred<ListToolsResult>()
    const tools = new CachedToolsList({
      fetchLive: () => live.promise, store: memoryStore(), onChanged: () => {}, log: () => {}, graceMs: 5,
    })
    const answer = tools.list()
    await new Promise(resolve => setTimeout(resolve, 20))
    live.resolve(listOf("first"))
    expect(await answer).toEqual(listOf("first"))
  })

  it("asks a slow daemon once, however many times the host lists", async () => {
    const live = deferred<ListToolsResult>()
    const fetchLive = vi.fn(() => live.promise)
    const tools = new CachedToolsList({
      fetchLive, store: memoryStore(listOf("a")), onChanged: () => {}, log: () => {}, graceMs: 5,
    })
    await Promise.all([tools.list(), tools.list()])
    await tools.list()
    expect(fetchLive).toHaveBeenCalledTimes(1)
    live.resolve(listOf("a"))
  })

  it("flush waits for the list being written, but not forever", async () => {
    const write = deferred<void>()
    const store: ToolsCacheStore = { read: async () => undefined, write: () => write.promise }
    const tools = new CachedToolsList({ fetchLive: async () => listOf("a"), store, onChanged: () => {}, log: () => {} })
    tools.observe(listOf("a"))
    let flushed = false
    const flush = tools.flush(5_000).then(() => {
      flushed = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(flushed).toBe(false)
    await tools.flush(5)
    write.resolve()
    await flush
    expect(flushed).toBe(true)
  })

  it("never stores an empty or partial list, nor the same list twice", async () => {
    const store = memoryStore()
    const tools = new CachedToolsList({ fetchLive: async () => listOf(), store, onChanged: () => {}, log: () => {} })
    tools.observe(listOf())
    tools.observe({ ...listOf("a"), nextCursor: "page-2" })
    await tools.flush()
    expect(store.writes).toBe(0)
    tools.observe(listOf("a"))
    tools.observe(listOf("a"))
    await tools.flush()
    expect(store.writes).toBe(1)
  })
})

describe("isToolsListCacheable", () => {
  it("skips mounts bound to one session", () => {
    expect(isToolsListCacheable(URL_A, {})).toBe(true)
    expect(isToolsListCacheable("http://127.0.0.1:18790/mcp", {})).toBe(true)
    expect(isToolsListCacheable("http://127.0.0.1:18790/mcp?callerSessionId=sess_1", {})).toBe(false)
    expect(isToolsListCacheable("http://127.0.0.1:18790/mcp?callerSessionId=cc:1", {})).toBe(false)
    expect(isToolsListCacheable("http://127.0.0.1:18790/mcp?callerSessionId=codex%3A1&host=codex", {})).toBe(false)
    expect(isToolsListCacheable(URL_A, { "x-agentproto-claude-session": "abc" })).toBe(false)
    expect(isToolsListCacheable("not a url", {})).toBe(false)
  })
})

describe("createToolsCacheStore", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bridge-tools-"))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it("lives under AGENTPROTO_HOME", () => {
    expect(toolsCacheDir({ AGENTPROTO_HOME: "/x" })).toBe(join("/x", "mcp-bridge-tools"))
  })

  it("round-trips per URL, keeps tool metadata, and never writes the URL", async () => {
    const list: ListToolsResult = {
      tools: [{ name: "panel", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://a/view" } } }],
    }
    const url = `${URL_A}&token=s3cret`
    await createToolsCacheStore(url, dir).write(list)
    expect(await createToolsCacheStore(url, dir).read()).toEqual(list)
    expect(await createToolsCacheStore(URL_A, dir).read()).toBeUndefined()
    const [name] = await readdir(dir)
    expect(name).not.toContain("s3cret")
    expect(await readFile(join(dir, name!), "utf8")).not.toContain("s3cret")
    if (process.platform !== "win32") expect((await stat(join(dir, name!))).mode & 0o777).toBe(0o600)
  })

  it("reads a damaged file as a miss", async () => {
    const store = createToolsCacheStore(URL_A, dir)
    await store.write(listOf("a"))
    const [name] = await readdir(dir)
    await writeFile(join(dir, name!), "{ truncated")
    expect(await store.read()).toBeUndefined()
  })

  it("keeps a bounded number of lists", async () => {
    for (let i = 0; i < MAX_CACHED_LISTS + 3; i++) {
      await createToolsCacheStore(`http://127.0.0.1:${20000 + i}/mcp`, dir).write(listOf("a"))
    }
    expect(await readdir(dir)).toHaveLength(MAX_CACHED_LISTS)
  })
})
