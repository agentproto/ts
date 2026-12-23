/**
 * Last known `tools/list` of a daemon URL, kept on disk for `mcp-bridge`.
 *
 * A stdio host gives up on a server whose `tools/list` does not answer in time
 * (Claude Desktop: 60 s). A daemon that just restarted on a loaded machine can
 * take longer than that, and the host then drops the whole connector. The
 * bridge asks the daemon first; when it has not answered within
 * `TOOLS_GRACE_MS`, it serves the last list it saw and refreshes behind it,
 * sending `notifications/tools/list_changed` when the fresh list differs.
 *
 * Only the LIST is cached. `tools/call` always goes to the daemon, which
 * applies its own gates, so a stale entry can name a tool the daemon then
 * refuses, never grant one.
 *
 * The list depends on the caller (surface, profile, denyTools, identity), all
 * of which ride in the URL, so the full URL is the key. It is stored hashed
 * only: its query string may carry a token.
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { ListToolsResultSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js"

/** How long a `tools/list` waits for the daemon before the cached list is served. */
export const TOOLS_GRACE_MS = 3_000
/** How long a closing bridge waits for a list still being written. */
export const TOOLS_FLUSH_MS = 1_000
/** Lists kept on disk (one per daemon URL), oldest dropped first. */
export const MAX_CACHED_LISTS = 32

export interface ToolsCacheStore {
  read(): Promise<ListToolsResult | undefined>
  write(list: ListToolsResult): Promise<void>
}

/** `$AGENTPROTO_HOME|~/.agentproto` + `mcp-bridge-tools`. */
export function toolsCacheDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return join(env.AGENTPROTO_HOME || join(homedir(), ".agentproto"), "mcp-bridge-tools")
}

/**
 * Whether the list of this mount can be reused by a later bridge process. A
 * mount bound to ONE session (attested Claude Code session, or a `sess_...`,
 * `cc:...` or `codex:...` caller) sees tools that depend on that session, and
 * the next process is another session.
 */
export function isToolsListCacheable(url: string, headers: Readonly<Record<string, string>>): boolean {
  if (Object.keys(headers).length > 0) return false
  try {
    return !/^(sess_|cc:|codex:)/.test(new URL(url).searchParams.get("callerSessionId") ?? "")
  } catch {
    return false
  }
}

/** Disk store for one daemon URL. Every failure is a cache miss, never an error. */
export function createToolsCacheStore(url: string, dir: string = toolsCacheDir()): ToolsCacheStore {
  const file = join(dir, `${createHash("sha256").update(url).digest("hex")}.json`)
  return {
    async read() {
      try {
        const parsed = ListToolsResultSchema.safeParse(JSON.parse(await readFile(file, "utf8")))
        return parsed.success ? parsed.data : undefined
      } catch {
        return undefined
      }
    },
    async write(list) {
      const tmp = `${file}.${randomUUID()}.tmp`
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(tmp, JSON.stringify(list), { mode: 0o600 })
        await rename(tmp, file)
        await prune(dir)
      } catch {
        await rm(tmp, { force: true }).catch(() => {})
      }
    },
  }
}

async function prune(dir: string): Promise<void> {
  const names = (await readdir(dir)).filter(name => name.endsWith(".json"))
  if (names.length <= MAX_CACHED_LISTS) return
  const aged = await Promise.all(
    names.map(async name => ({ name, at: (await stat(join(dir, name))).mtimeMs })),
  )
  aged.sort((a, b) => b.at - a.at)
  await Promise.all(aged.slice(MAX_CACHED_LISTS).map(({ name }) => rm(join(dir, name), { force: true })))
}

export interface CachedToolsListOptions {
  /** Ask the daemon (waits for the connection). */
  fetchLive: () => Promise<ListToolsResult>
  /** Absent: no cache, every list comes from the daemon. */
  store?: ToolsCacheStore
  /** Tell the host to list again: the list it was given is out of date. */
  onChanged: () => void
  log: (line: string) => void
  graceMs?: number
}

/** `tools/list` answered by the daemon, or by the last known list when it is slow. */
export class CachedToolsList {
  private inFlight: Promise<ListToolsResult> | undefined
  /** Text of the list last sent to the host. */
  private served: string | undefined
  /** Text of the list last written, to skip identical writes. */
  private stored: string | undefined
  /** Writes in progress, in order. */
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly opts: CachedToolsListOptions) {}

  async list(): Promise<ListToolsResult> {
    const { store } = this.opts
    const live = this.fetch()
    if (!store) return this.serve(await live)

    const settled = await settleWithin(live, this.opts.graceMs ?? TOOLS_GRACE_MS)
    if (settled) return this.serve(settled)
    const cached = await store.read()
    // Nothing known yet: wait for the daemon, or fail with its own error.
    if (!cached) return this.serve(await live)
    this.opts.log(
      `agentproto mcp-bridge: daemon slow to list its tools, serving the last known ${cached.tools.length} tool(s)`,
    )
    this.serve(cached)
    // The live answer may have landed while the file was being read.
    void live.then(fresh => this.observe(fresh), () => {})
    return cached
  }

  /** Record a list the daemon just gave, whoever asked for it. */
  observe(list: ListToolsResult): void {
    this.save(list)
    const text = JSON.stringify(list)
    if (this.served !== undefined && this.served !== text) {
      // Once per change: the host's next `tools/list` sets it again.
      this.served = text
      this.opts.onChanged()
    }
  }

  /** Resolves once the lists seen so far are on disk, or after `ms`. */
  async flush(ms: number = TOOLS_FLUSH_MS): Promise<void> {
    await settleWithin(this.writing, ms)
  }

  private serve(list: ListToolsResult): ListToolsResult {
    this.served = JSON.stringify(list)
    return list
  }

  /** One daemon request at a time: a host that retries must not pile them up. */
  private fetch(): Promise<ListToolsResult> {
    if (this.inFlight) return this.inFlight
    const run = this.opts.fetchLive().finally(() => {
      this.inFlight = undefined
    })
    this.inFlight = run
    run.then(list => this.save(list), () => {})
    return run
  }

  private save(list: ListToolsResult): void {
    // An empty or partial list is not worth replaying to a host.
    if (!this.opts.store || list.tools.length === 0 || list.nextCursor) return
    const text = JSON.stringify(list)
    if (text === this.stored) return
    this.stored = text
    const { store } = this.opts
    this.writing = this.writing.then(() => store.write(list)).catch(() => {})
  }
}

/** The value of `promise`, or undefined when it fails or takes longer than `ms`. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  try {
    return await Promise.race([promise.catch(() => undefined), timeout])
  } finally {
    clearTimeout(timer)
  }
}
