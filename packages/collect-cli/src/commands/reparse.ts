import { lstat, mkdir, realpath, rm } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import {
  Actor,
  CollectItem,
  type CollectStore,
  CollectTask,
  type Connector,
  Observation,
  type ParseResult,
  Pickup,
  type RawIndexEntry,
  canonicalUrl,
  itemIdFromUrl,
  itemSeenKeys,
  seenKey,
  sha256Hex,
  stableStringify,
  textFingerprint,
} from "@agentproto/collect"
import { initStore } from "@agentproto/collect/node"
import { type ExitCode, type Io, UsageError, err, out, outJson } from "../io"
import { parse, positional } from "../args"
import { announce, loadConnectors, storePathOf } from "../load"
import { CONNECTOR_OPTION } from "./connectors"
import { open } from "./shared"

interface Totals {
  raws: number
  parsed: number
  failedRaws: number
  /** Raws parsed with a synthetic task because the original task could not be found. */
  legacyTaskFallbacks: number
  /** Unreadable lines in the source raw index. */
  skippedIndexLines: number
  interrupted: boolean
  items: number
  duplicates: number
  observations: number
  actors: number
  pickups: number
  problems: string[]
}

/** Rebuild one raw's records into `target`, with the same dedup levels the engine applies. */
async function ingestRaw(
  target: CollectStore,
  connector: Connector,
  entry: RawIndexEntry,
  position: number,
  bytes: Uint8Array,
  task: CollectTask,
  writtenActors: Set<string>,
  totals: Totals,
): Promise<void> {
  const parsed: ParseResult = await connector.parse({
    connector: connector.id,
    task: CollectTask.parse(task),
    raw: { ref: entry.ref, url: entry.url, ext: entry.ext, bytes, httpStatus: entry.httpStatus, contentType: entry.contentType, fetchedAt: entry.fetchedAt, transport: entry.transport as never },
  })
  const keyOf = (kind: string, i: number) => sha256Hex(JSON.stringify([entry.runId ?? "", "reparse", position, entry.hash, kind, i]))
  const items: CollectItem[] = []
  for (const p of parsed.items ?? []) {
    const canonical = p.canonicalUrl ?? (p.url ? canonicalUrl(p.url) : undefined)
    const id = p.id ?? (canonical ? await itemIdFromUrl(p.source, canonical) : undefined)
    if (!id) throw new Error("an item needs an id or a url")
    const contentId = p.contentId ?? (p.text ? await textFingerprint(p.text) : undefined)
    const item = CollectItem.parse({
      ...p,
      id,
      canonicalUrl: canonical,
      contentId,
      firstSeenAt: p.firstSeenAt ?? entry.fetchedAt,
      runId: entry.runId,
      rawRefs: [...new Set([...(p.rawRefs ?? []), entry.ref])],
    })
    if (connector.ext && item.ext !== undefined) connector.ext.parse(item.ext)
    items.push(item)
  }
  const observations: Observation[] = []
  for (const [i, o] of (parsed.observations ?? []).entries()) {
    observations.push(
      Observation.parse({ measuredAt: entry.fetchedAt, transport: entry.transport, rawRef: entry.ref, ...o, runId: entry.runId, taskId: "reparse", recordKey: await keyOf("observation", i) }),
    )
  }
  const pickups: Pickup[] = []
  for (const [i, p] of (parsed.pickups ?? []).entries()) {
    pickups.push(
      Pickup.parse({
        firstSeenAt: entry.fetchedAt,
        measuredAt: entry.fetchedAt,
        ...p,
        runId: entry.runId,
        taskId: "reparse",
        recordKey: await keyOf("pickup", i),
        evidence: { rawRef: entry.ref, ...p.evidence },
      }),
    )
  }
  const actors = (parsed.actors ?? []).map((a) => Actor.parse(a))

  // Everything parsed and validated: now write.
  const idMap = new Map<string, string>()
  const resolveId = async (id: string) => idMap.get(id) ?? (await target.seenGet(seenKey("id", id))) ?? id
  const created: CollectItem[] = []
  for (const item of items) {
    const idKey = seenKey("id", item.id)
    let owner = await target.seenGet(idKey)
    if (owner === undefined && (await target.seenHas(idKey))) owner = item.id
    let level = owner ? 1 : 0
    if (!owner && item.canonicalUrl) {
      owner = await target.seenGet(seenKey("url", item.canonicalUrl))
      if (owner) level = 2
    }
    if (owner) {
      idMap.set(item.id, owner)
      if (level === 2) await target.seenAdd(idKey, owner)
      totals.duplicates++
      continue
    }
    await target.upsertItem(item)
    for (const k of itemSeenKeys(item)) await target.seenAdd(k, item.id)
    created.push(item)
    totals.items++
  }
  for (const item of created) {
    if (!item.links) continue
    const links = { ...item.links }
    let changed = false
    for (const name of ["target", "parent", "root", "quoted"] as const) {
      const v = links[name]
      if (v === undefined) continue
      const r = await resolveId(v)
      if (r !== v) {
        links[name] = r
        changed = true
      }
    }
    if (changed) await target.upsertItem({ ...item, links })
  }
  for (const o of observations) {
    await target.appendObservation({ ...o, itemId: await resolveId(o.itemId) })
    totals.observations++
  }
  for (const a of actors) {
    const k = stableStringify(a)
    if (writtenActors.has(k)) continue
    writtenActors.add(k)
    await target.appendActor(a)
    totals.actors++
  }
  for (const p of pickups) {
    await target.appendPickup({ ...p, itemId: await resolveId(p.itemId), ...(p.pickupItemId ? { pickupItemId: await resolveId(p.pickupItemId) } : {}) })
    totals.pickups++
  }
}

/** The real path a not-yet-existing path will have: its deepest existing ancestor resolved, the rest appended. */
async function realTarget(path: string): Promise<string> {
  const rest: string[] = []
  let cur = path
  for (;;) {
    try {
      return join(await realpath(cur), ...rest.reverse())
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
      const parent = dirname(cur)
      if (parent === cur) throw e
      rest.push(basename(cur))
      cur = parent
    }
  }
}

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep)

/**
 * Copy into the target the run records the copied raws refer to: the frozen
 * recipe, the plan entries and the task log entries of those task ids. A
 * reparse of the rebuilt store then finds each raw's task and is clean.
 */
async function copyRuns(source: CollectStore, target: CollectStore, referenced: Map<string, Set<string>>, problems: string[]): Promise<void> {
  for (const [runId, taskIds] of referenced) {
    const run = await source.getRun(runId)
    if (!run) continue
    await target.createRun(runId, run.recipe, { ...(run.connectorModules ? { connectorModules: run.connectorModules } : {}), origin: "reparse" })
    const plan = (await source.readPlan(runId))?.filter((e) => taskIds.has(e.taskId))
    if (plan?.length) await target.writePlan(runId, plan)
    const log = source.tasks(runId)
    for await (const t of log) if (taskIds.has(t.taskId)) await target.appendTask(runId, t)
    if (log.skipped) problems.push(`run ${runId}: ${log.skipped} unreadable line(s) in its task log were not copied`)
  }
}

/** The task a raw came from, read from the run's task log; undefined when the raw predates task ids or the log lacks it. */
async function originalTask(source: CollectStore, cache: Map<string, Map<string, CollectTask>>, entry: RawIndexEntry): Promise<CollectTask | undefined> {
  if (!entry.runId || !entry.taskId) return undefined
  let tasks = cache.get(entry.runId)
  if (!tasks) {
    tasks = new Map()
    for await (const t of source.tasks(entry.runId)) {
      const p = t.payload as { id?: string; kind?: string; params?: Record<string, unknown> } | undefined
      if (p && typeof p.id === "string") tasks.set(t.taskId, { id: p.id, ...(p.kind ? { kind: p.kind } : {}), params: p.params ?? {} })
    }
    cache.set(entry.runId, tasks)
  }
  return tasks.get(entry.taskId)
}

/**
 * Rebuild items, observations, actors and pickups from the stored raw
 * responses, through each connector's pure `parse`. No network.
 *
 * The source store is never modified: the result goes into a new store
 * (`--into`), a path that must not exist yet. It is reserved by creating the
 * directory exclusively, resolved through symlinks, and may not lie inside the
 * source (or contain it). Its writer lock is held for the whole rebuild. Each
 * raw is parsed with the task that fetched it (read from the run log); a raw
 * without a task id gets a synthetic task, which is counted and makes the exit
 * code 1. Raw bodies are copied with their index lines, and so are the recipe, plan and
 * task log entries of the runs they refer to (they keep no report: the copy is for
 * reparsing, not for `resume`), so the new store is complete on its own and can be reparsed again with the same tasks. The rest of the run
 * history (events, sampling, reports) is not copied. A signal stops it between
 * raws: the target is then incomplete and the exit code is 1.
 */
export async function runReparse(argv: string[], io: Io): Promise<ExitCode> {
  const { values, positionals } = parse(argv, { ...CONNECTOR_OPTION, store: { type: "string" }, into: { type: "string" } })
  positional(positionals, "none", 0)
  if (!values.into) throw new UsageError("reparse needs --into <new store path>: the source store is never rewritten in place")
  const sourcePath = storePathOf(io, values.store)
  const wanted = resolve(io.cwd, values.into)

  const loadedAll = await loadConnectors(values.connector ?? [], io.cwd)
  announce(io, loadedAll)
  const { registry } = loadedAll
  const source = await open(sourcePath)

  // Reserve the target: it must not exist (not even as a symlink), and its real location must be disjoint from the source.
  const exists = await lstat(wanted).then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return false
      throw new UsageError(`--into ${values.into} cannot be used: ${e.message}`)
    },
  )
  if (exists) throw new UsageError(`--into ${values.into} already exists; reparse writes a new store and never reuses a path`)
  const target = await realTarget(wanted)
  const realSource = await realpath(sourcePath)
  if (inside(target, realSource) || inside(realSource, target)) {
    throw new UsageError("--into and the source store must not contain each other (symlinks resolved)")
  }
  await mkdir(dirname(target), { recursive: true })
  try {
    await mkdir(target)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`--into ${values.into} was taken by another process`)
    throw e
  }

  const totals: Totals = {
    raws: 0,
    parsed: 0,
    failedRaws: 0,
    legacyTaskFallbacks: 0,
    skippedIndexLines: 0,
    interrupted: false,
    items: 0,
    duplicates: 0,
    observations: 0,
    actors: 0,
    pickups: 0,
    problems: [],
  }
  let sourceLock: Awaited<ReturnType<CollectStore["acquireLock"]>> | undefined
  let targetLock: Awaited<ReturnType<CollectStore["acquireLock"]>> | undefined
  try {
    // Hold the source lock while reading, so no run writes under us; the target lock for the whole rebuild.
    sourceLock = await source.acquireLock()
    const out = await initStore(target)
    targetLock = await out.acquireLock()
    const writtenActors = new Set<string>()
    const taskCache = new Map<string, Map<string, CollectTask>>()
    /** Run id to the task ids of the raws copied, so the target can carry the run records they refer to. */
    const referenced = new Map<string, Set<string>>()
    let position = 0
    const index = source.rawIndex()
    for await (const entry of index) {
      if (io.signal?.aborted) {
        totals.interrupted = true
        break
      }
      totals.raws++
      if (!values.quiet && (totals.raws === 1 || totals.raws % 25 === 0)) err(io, `[reparse] ${totals.raws} raw(s)`)
      const bytes = await source.getRaw(entry.ref)
      if (!bytes) {
        totals.problems.push(`${entry.ref}: raw body is missing`)
        position++
        continue
      }
      if (entry.runId && entry.taskId) {
        const ids = referenced.get(entry.runId) ?? new Set<string>()
        ids.add(entry.taskId)
        referenced.set(entry.runId, ids)
      }
      await out.putRaw({
        connector: entry.connector,
        ext: entry.ext,
        bytes,
        url: entry.url,
        fetchedAt: entry.fetchedAt,
        httpStatus: entry.httpStatus,
        contentType: entry.contentType,
        transport: entry.transport,
        runId: entry.runId,
        taskId: entry.taskId,
        failure: entry.failure,
      })
      if (entry.failure) {
        totals.failedRaws++
        position++
        continue
      }
      const connector = registry.get(entry.connector)
      if (!connector) {
        const msg = `connector "${entry.connector}" is not registered (load it with --connector <module>)`
        if (!totals.problems.includes(msg)) totals.problems.push(msg)
        position++
        continue
      }
      let task = await originalTask(source, taskCache, entry)
      if (!task) {
        totals.legacyTaskFallbacks++
        task = { id: `reparse:${entry.hash.slice(0, 12)}`, params: {} }
      }
      try {
        await ingestRaw(out, connector, entry, position, bytes, task, writtenActors, totals)
        totals.parsed++
      } catch (e) {
        totals.problems.push(`${entry.ref}: ${e instanceof Error ? e.message : String(e)}`)
      }
      position++
    }
    totals.skippedIndexLines = index.skipped
    await copyRuns(source, out, referenced, totals.problems)
  } catch (e) {
    // Never leave an empty reservation behind when nothing was written.
    if (!targetLock) await rm(target, { recursive: true, force: true }).catch(() => undefined)
    throw e
  } finally {
    await targetLock?.release().catch(() => undefined)
    await sourceLock?.release().catch(() => undefined)
  }
  if (values.json) outJson(io, { into: target, ...totals })
  else {
    out(io, `reparsed ${totals.parsed} of ${totals.raws} raw(s) into ${target}`)
    out(io, `items=${totals.items} duplicates=${totals.duplicates} observations=${totals.observations} actors=${totals.actors} pickups=${totals.pickups} failedRaws=${totals.failedRaws}`)
    if (totals.legacyTaskFallbacks) err(io, `warning: ${totals.legacyTaskFallbacks} raw(s) have no recorded task; parsed with a synthetic task, results may differ`)
    if (totals.skippedIndexLines) err(io, `warning: ${totals.skippedIndexLines} unreadable line(s) in the raw index were skipped`)
    if (totals.interrupted) err(io, "interrupted: the new store is incomplete")
    for (const p of totals.problems) err(io, `problem: ${p}`)
  }
  const clean = totals.problems.length === 0 && totals.legacyTaskFallbacks === 0 && totals.skippedIndexLines === 0 && !totals.interrupted
  return clean ? 0 : 1
}
