/**
 * `.agentproto/` config dir — runtime-managed state at the root of
 * every workspace. Mirrors the `.git/` model: user-content stays at
 * the workspace root (HEARTBEAT.md, conversations/, .agents/) while
 * everything the runtime owns lives in `<workspace>/.agentproto/`.
 *
 * What goes here today:
 *   - `runtime.json` — boot-time snapshot of the live config (PID,
 *     port, resolved workspace, MCP server name, startedAt). Useful
 *     for `cat .agentproto/runtime.json` diagnostics + future tooling
 *     that wants to discover a running gateway from disk.
 *
 * The same snapshot is ALSO mirrored to the central, workspace-
 * independent daemon registry at `~/.agentproto/daemons/<port>.json`
 * (see daemonRegistryDir / writeDaemonRegistryEntry below). The
 * per-workspace file only helps `cat`-style local diagnostics and
 * discovery for REGISTERED workspaces; a daemon launched from an
 * arbitrary cwd (tunnel mode, a repo checkout) writes its workspace
 * file somewhere discovery never walks. The central entry is what
 * makes `agentproto chat` / `sessions` find such a daemon.
 *
 * What does NOT go here:
 *   - HEARTBEAT.md — user-edited content
 *   - conversations/ — user-readable chat history
 *   - .agents/ — user-authored manifests
 *
 * The `.agentproto/` dir is safe to gitignore. The per-boot bearer token
 * (gating mutating HTTP routes: POST /sessions/*, WS /sessions/:id/pty)
 * is kept in the daemon's own home only: `daemons/<port>.json` under
 * `agentprotoHome()`, and `runtime.json` when the daemon's workspace IS
 * that same directory. The `runtime.json` of any other workspace carries
 * no token. The token lives in RAM + on disk only, never logged; files are
 * mode 0600 in a 0700 directory, so only processes running as the daemon's
 * user can read it. A browser-loaded localhost page CAN'T read it, which is
 * what defends against the localhost-DNS-rebinding drive-by spawn vector.
 */

import { agentprotoHome } from "./agentproto-home.js"
import { chmod, mkdir, readdir, readFile, realpath, stat, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { writeFileAtomic } from "./automation/atomic-write.js"

export interface RuntimeMeta {
  /** Absolute path to the workspace root the gateway is bound to. */
  workspace: string
  /** HTTP listener port. */
  port: number
  /** HTTP bind address (loopback or `0.0.0.0`). */
  bind: string
  /** Process id of the running gateway. */
  pid: number
  /** Wall-clock ISO timestamp at boot. */
  startedAt: string
  /** MCP server name advertised in the initialize handshake. */
  name: string
  /** AIP doctype names + extensions registered as MCP CRUD tools. */
  registered: readonly string[]
  /**
   * Per-boot bearer token. Required on mutating routes (POST
   * /sessions/*, POST /sessions/:id/kill, DELETE /sessions/:id, and
   * WS upgrade to /sessions/:id/pty). Random uuid generated at boot
   * by createGateway; regenerated each restart.
   */
  token: string
}

/** True when `a` and `b` are the same directory, a link to it included. */
async function sameDirectory(a: string, b: string): Promise<boolean> {
  const real = async (p: string): Promise<string> => realpath(p).catch(() => resolve(p))
  return (await real(a)) === (await real(b))
}

/**
 * Publish the daemon's meta. The registry entry (`<home>/daemons/<port>.json`)
 * is written FIRST and carries the per-boot token; then the workspace's
 * `runtime.json` is written WITHOUT it, unless that workspace's `.agentproto`
 * is the daemon's own home (compared by real path, so a link to it counts),
 * where the file is the home's own and keeps the token. A failure of the
 * registry write is recorded (`daemonRegistryHealth()`) and logged, never
 * thrown: the daemon keeps running, degraded. The workspace file never gets
 * the token to make up for it. Both files are written atomically.
 */
export async function writeRuntimeMeta(
  workspace: string,
  meta: RuntimeMeta,
): Promise<void> {
  retries.delete(meta.port)
  if (!(await tryWriteRegistryEntry(meta))) scheduleRegistryRetry(meta)
  const dir = join(workspace, ".agentproto")
  try {
    await mkdir(dir, { recursive: true })
    const keepsToken = await sameDirectory(dir, agentprotoHome())
    const { token: _token, ...tokenless } = meta
    await writeFileAtomic(join(dir, "runtime.json"), JSON.stringify(keepsToken ? meta : tokenless, null, 2) + "\n", 0o600)
  } catch (err) {
    console.error("[runtime] failed to write .agentproto/runtime.json:", err)
  }
}

type RegistryWrite = { ok: true } | { ok: false; code: string }
/** The last write of the registry entry of each port this process serves. */
const registryWrites = new Map<number, RegistryWrite>()

/**
 * What `/health` and `daemon_health` say of the registry entries of this process: nothing before the first write,
 * `{ ok: true }` when every port's last write was good, `{ ok: false, code }` (the error code only: no path, no
 * content) while any port's last write failed, in which case `status` is `"degraded"` (a good write on another port
 * does not clear it, and a port's state goes when that port stops): the daemon runs, but clients that find it through its registry entry will not.
 */
export function daemonRegistryHealth(): Record<string, unknown> {
  if (registryWrites.size === 0) return {}
  const failed = [...registryWrites.values()].find((w): w is { ok: false; code: string } => !w.ok)
  if (failed === undefined) return { daemonRegistry: { ok: true } }
  return {
    status: "degraded",
    daemonRegistry: {
      ok: false,
      code: failed.code,
      message: "The daemon's registry entry could not be written, so clients that look a daemon up there will not find it.",
    },
  }
}

/** `~/.agentproto/daemons/` — the central, workspace-independent daemon
 *  registry. Each live daemon owns one `<port>.json` here. */
export function daemonRegistryDir(): string {
  return resolve(agentprotoHome(), "daemons")
}

function daemonRegistryPath(port: number): string {
  return join(daemonRegistryDir(), `${port}.json`)
}

/** Writes the entry and records the outcome for `daemonRegistryHealth()`. True when it was written. Never throws. */
async function tryWriteRegistryEntry(meta: RuntimeMeta): Promise<boolean> {
  try {
    const dir = daemonRegistryDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700).catch(() => undefined)
    await writeFileAtomic(daemonRegistryPath(meta.port), JSON.stringify(meta, null, 2) + "\n", 0o600)
    registryWrites.set(meta.port, { ok: true })
    return true
  } catch (err) {
    registryWrites.set(meta.port, { ok: false, code: (err as NodeJS.ErrnoException).code ?? "unknown" })
    console.error("[runtime] failed to write daemons/<port>.json:", err)
    return false
  }
}

/**
 * Write `<registry>/<port>.json` atomically (a reader never sees it empty or half written), mode 0600 in a 0700
 * directory (holds the bearer token). Never throws: a failure is logged and recorded for `daemonRegistryHealth()`.
 */
export async function writeDaemonRegistryEntry(meta: RuntimeMeta): Promise<void> {
  await tryWriteRegistryEntry(meta)
}

/** How long a daemon whose registry entry could not be written waits before it tries again. */
export const REGISTRY_RETRY_MS = 60_000

interface RegistryRetry {
  meta: RuntimeMeta
  stopped: boolean
  timer?: NodeJS.Timeout
  attempt?: Promise<void>
}
const retries = new Map<number, RegistryRetry>()

/** Tries again in a minute, and again after each failure, until one write succeeds or the daemon stops. */
function scheduleRegistryRetry(meta: RuntimeMeta): void {
  const existing = retries.get(meta.port)
  if (existing?.stopped) return // the daemon is stopping: nothing is written any more
  const state: RegistryRetry = existing ?? { meta, stopped: false }
  state.meta = meta
  retries.set(meta.port, state)
  if (state.timer !== undefined) return
  state.timer = setTimeout(() => {
    state.timer = undefined
    state.attempt = (async () => {
      if (state.stopped) return
      const written = await tryWriteRegistryEntry(state.meta)
      if (written) {
        retries.delete(state.meta.port)
        // The daemon began to stop while the write was in flight: the entry would outlive it.
        if (state.stopped) {
          await unlinkDaemonRegistryEntry(state.meta.port, state.meta.pid)
          registryWrites.delete(state.meta.port)
        }
      } else if (!state.stopped) {
        scheduleRegistryRetry(state.meta)
      }
    })().finally(() => {
      state.attempt = undefined
    })
  }, REGISTRY_RETRY_MS)
  state.timer.unref()
}

/**
 * Called when the daemon on `port` begins to stop: no retry runs or starts after this (a write already in flight is
 * awaited, and its entry removed). A later start on the same port begins afresh.
 */
export async function stopRegistryRetry(port: number): Promise<void> {
  const state = retries.get(port) ?? ({ stopped: true } as RegistryRetry)
  state.stopped = true
  retries.set(port, state)
  if (state.timer !== undefined) clearTimeout(state.timer)
  state.timer = undefined
  await state.attempt
  registryWrites.delete(port)
}

/** True when the file at `path` is a meta published by the process `pid`. A file that is missing, empty or unreadable is not. */
async function publishedBy(path: string, pid: number): Promise<boolean> {
  try {
    return (JSON.parse(await readFile(path, "utf8")) as { pid?: unknown }).pid === pid
  } catch {
    return false
  }
}

/** Remove a daemon's central registry entry, only when it was published by `pid` (this process by default): after a
 *  restart on the same port the entry is the new daemon's. Best-effort; missing is a no-op. */
export async function unlinkDaemonRegistryEntry(port: number, pid: number = process.pid): Promise<void> {
  try {
    const path = daemonRegistryPath(port)
    if (await publishedBy(path, pid)) await unlink(path)
  } catch {
    // ENOENT / permission — not worth surfacing on shutdown.
  }
}

/**
 * Read every entry in the central daemon registry, newest-first by
 * `startedAt`. No liveness filtering here — callers decide (discovery
 * skips dead PIDs; the sweep deletes them). Malformed / unreadable
 * entries are skipped silently.
 */
export async function readDaemonRegistry(): Promise<
  Array<{ meta: Partial<RuntimeMeta> & Record<string, unknown>; path: string; mtime: Date }>
> {
  return (await scanDaemonRegistry()).entries
}

type RegistryEntry = { meta: Partial<RuntimeMeta> & Record<string, unknown>; path: string; mtime: Date }

/** The entries of the registry, newest first, and the paths it holds that could not be read as one (empty, malformed). */
async function scanDaemonRegistry(): Promise<{ exists: boolean; entries: RegistryEntry[]; unreadable: Array<{ path: string; mtime: Date | undefined }>; denied: string[]; leftovers: string[] }> {
  let names: string[]
  try {
    names = await readdir(daemonRegistryDir())
  } catch {
    return { exists: false, entries: [], unreadable: [], denied: [], leftovers: [] } // registry dir doesn't exist yet — no daemons published.
  }
  const entries: RegistryEntry[] = []
  const unreadable: Array<{ path: string; mtime: Date | undefined }> = []
  const denied: string[] = []
  const leftovers: string[] = []
  for (const name of names) {
    const path = join(daemonRegistryDir(), name)
    if (name.endsWith(".tmp")) {
      leftovers.push(path)
      continue
    }
    if (!name.endsWith(".json")) continue
    const mtime = await stat(path).then(st => st.mtime, () => undefined)
    try {
      const raw = await readFile(path, "utf8")
      if (mtime === undefined) throw new Error("gone")
      const parsed: unknown = JSON.parse(raw)
      // Valid JSON that is not an object (`null`, `3`, `[]`) is no entry either.
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an entry")
      entries.push({ meta: parsed as Record<string, unknown>, path, mtime })
    } catch (err) {
      // A file this process may not read is not a damaged one: it is reported by the sweep and never removed.
      const code = (err as NodeJS.ErrnoException).code
      if (code === "EACCES" || code === "EPERM") denied.push(path)
      else unreadable.push({ path, mtime })
    }
  }
  // Newest daemon first — discovery prefers the most recently booted.
  return { exists: true, entries: entries.sort((a, b) => b.mtime.getTime() - a.mtime.getTime()), unreadable, denied, leftovers }
}

/** A file a writer could still be finishing is left alone for this long. */
const REGISTRY_SETTLE_MS = 60_000

/**
 * Delete central registry entries whose PID is dead (kill -9, crash,
 * reboot). Returns the paths cleaned. Called at `serve` boot — the same
 * footgun the per-workspace sweep guards against, applied to the central
 * registry. Skips `currentPort` (the booting daemon's own entry).
 */
export async function sweepStaleDaemonRegistry(currentPort: number): Promise<string[]> {
  const cleaned: string[] = []
  const dir = daemonRegistryDir()
  const { exists, entries, unreadable, denied, leftovers } = await scanDaemonRegistry()
  // The directory is tightened whatever it holds: nothing, only entries nobody can read, or live ones.
  if (exists) await chmod(dir, 0o700).catch(() => undefined)
  for (const entry of entries) {
    // An entry written by an older daemon may have been created with looser permissions.
    await chmod(entry.path, 0o600).catch(() => undefined)
    if (entry.meta.port === currentPort) continue
    const pid = entry.meta.pid
    if (typeof pid === "number" && !isPidAlive(pid)) {
      try {
        await unlink(entry.path)
        cleaned.push(entry.path)
      } catch {
        // ignore — best-effort
      }
    }
  }
  for (const path of denied) console.warn(`[runtime] cannot read an entry of the daemon registry (permission denied), left in place: ${path.split(/[\\/]/).pop()}`)
  // An entry nobody can read is reported, and removed once no writer can still be finishing it.
  const now = Date.now()
  for (const { path, mtime } of [...unreadable, ...leftovers.map(path => ({ path, mtime: undefined }))]) {
    const settled = mtime !== undefined ? now - mtime.getTime() > REGISTRY_SETTLE_MS : (await stat(path).then(st => now - st.mtime.getTime() > REGISTRY_SETTLE_MS, () => false))
    if (!settled) continue
    const removed = await unlink(path).then(() => true, () => false)
    if (!removed) continue
    cleaned.push(path)
    console.warn(`[runtime] removed an unreadable entry of the daemon registry: ${path.split(/[\\/]/).pop()}`)
  }
  return cleaned
}

/**
 * Buckets served by a daemon OTHER than the one on `currentPort` that is
 * actually alive (registry entry with a live PID). The boot passes use it to
 * tell "this row belongs to another running daemon — leave it" apart from
 * "no daemon serves this row's bucket — it is stranded unless we take it":
 * a sandbox session spawned into a workspace bucket nobody serves otherwise
 * stays a `daemon-restart` ghost forever while its box keeps running.
 * `bucketOf` maps a daemon's workspace path to its bucket slug.
 */
export async function bucketsServedByOtherLiveDaemons(
  currentPort: number,
  bucketOf: (workspacePath: string) => string,
): Promise<Set<string>> {
  const buckets = new Set<string>()
  for (const entry of await readDaemonRegistry()) {
    const { port, pid, workspace } = entry.meta
    if (port === currentPort) continue
    if (typeof pid !== "number" || !isPidAlive(pid)) continue
    if (typeof workspace !== "string" || workspace.length === 0) continue
    buckets.add(bucketOf(workspace))
  }
  return buckets
}

/**
 * Delete `<workspace>/.agentproto/runtime.json` and the registry entry of `port`, each only when it was published
 * by `pid` (this process by default): a daemon that stops after a new one took over its port or its workspace
 * leaves the new daemon's files alone. Best-effort — called from the graceful shutdown path. A missing file is a
 * no-op.
 */
export async function unlinkRuntimeMeta(
  workspace: string,
  port?: number,
  pid: number = process.pid,
): Promise<void> {
  try {
    const path = join(workspace, ".agentproto", "runtime.json")
    if (await publishedBy(path, pid)) await unlink(path)
  } catch {
    // ENOENT / permission — not worth surfacing on shutdown.
  }
  // Tear down the matching central registry entry too (when the caller
  // knows the port) so discovery doesn't pick up a dead daemon.
  if (typeof port === "number") await unlinkDaemonRegistryEntry(port, pid)
}

/**
 * Read a runtime.json from `<workspace>/.agentproto/`. Returns the
 * parsed object (no validation) plus the on-disk mtime, or null when
 * the file is missing / unreadable / malformed.
 */
export async function readRuntimeMeta(workspace: string): Promise<{
  meta: Partial<RuntimeMeta> & Record<string, unknown>
  mtime: Date
} | null> {
  const path = join(workspace, ".agentproto", "runtime.json")
  try {
    const [raw, st] = await Promise.all([readFile(path, "utf8"), stat(path)])
    const meta: unknown = JSON.parse(raw)
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null
    return { meta: meta as Record<string, unknown>, mtime: st.mtime }
  } catch {
    return null
  }
}

/**
 * For each `workspace` path, check whether its runtime.json points
 * at a now-dead PID; if so, delete it. Returns the list of paths
 * that were cleaned. Called by `agentproto serve` at boot to keep
 * the discovery layer's view of "live daemons" honest — a stale
 * file with the same port as the new daemon is the classic source
 * of `sessions_unauthorized` 401s.
 *
 * Skips the running daemon's own workspace (passed in as
 * `currentWorkspace`) since that file is OURS to write.
 */
export async function sweepStaleRuntimeMetas(
  workspaces: readonly string[],
  currentWorkspace: string,
): Promise<string[]> {
  const cleaned: string[] = []
  for (const ws of workspaces) {
    if (ws === currentWorkspace) continue
    const meta = await readRuntimeMeta(ws)
    if (!meta) continue
    const pid = meta.meta.pid
    if (typeof pid === "number" && !isPidAlive(pid)) {
      try {
        await unlink(join(ws, ".agentproto", "runtime.json"))
        cleaned.push(join(ws, ".agentproto", "runtime.json"))
      } catch {
        // ignore — best-effort
      }
    }
  }
  return cleaned
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EPERM") return true // exists, foreign user
    return false
  }
}
