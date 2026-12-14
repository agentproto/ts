/**
 * Filesystem `BatchStore` — a batch outlives the process; anyone with the id
 * can re-attach. Layout: `<stateDir>/batches/<id>/{manifest.json,
 * requests.jsonl, results.jsonl}`. `stateDir` is an explicit constructor
 * option — callers decide where state lives (a workspace dir, `~/.agentproto`,
 * a tmpdir in tests); this package never defaults to a real home directory.
 */

import { randomBytes } from "node:crypto"
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import {
  batchHandleSchema,
  batchRequestSchema,
  batchResultSchema,
  batchSubmitOptionsSchema,
  type BatchHandle,
  type BatchRequest,
  type BatchResult,
  type BatchSubmitOptions,
} from "./types.js"

const manifestSchema = z.object({
  handle: batchHandleSchema,
  submitOptions: batchSubmitOptionsSchema.optional(),
})

/** A batch's full durable state: the handle, what was sent, and what has
 *  come back so far — deduped by `customId`, last write wins. */
export interface BatchRecord {
  readonly handle: BatchHandle
  readonly submitOptions?: BatchSubmitOptions
  readonly requests: readonly BatchRequest[]
  readonly results: readonly BatchResult[]
}

export interface BatchStoreOptions {
  readonly stateDir: string
}

function parseJsonl<T>(raw: string, schema: z.ZodType<T>): T[] {
  return raw
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => schema.parse(JSON.parse(line)))
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${randomBytes(8).toString("hex")}`
  await writeFile(tmp, content, "utf8")
  await rename(tmp, target)
}

function missingFile<T>(error: NodeJS.ErrnoException, fallback: T): T {
  if (error.code === "ENOENT") return fallback
  throw error
}

interface RegistryRecord {
  id: string
  createdAt: string
}

export interface BatchRegistryOptions {
  /** Read legacy flat JSON records from this directory when absent from the registry. */
  readonly legacyDir?: string
  /** Prune records older than this age, measured from creation. */
  readonly retentionMs?: number
}

/** Durable job records. Item manifests and results are stored by BatchStore alongside them. */
export class BatchRegistry<T extends RegistryRecord> {
  constructor(
    private readonly root: string,
    private readonly schema: z.ZodType<T>,
    private readonly options: BatchRegistryOptions,
  ) {}

  async save(record: T): Promise<void> {
    if (!isRecordId(record.id)) throw new Error(`Invalid batch id "${record.id}"`)
    await writeAtomic(path.join(this.root, `${record.id}.json`), JSON.stringify(record, null, 2))
  }

  async load(id: string): Promise<T | undefined> {
    if (!isRecordId(id)) return undefined
    const file = `${id}.json`
    let raw = await readFile(path.join(this.root, file), "utf8").catch(error => missingFile(error, undefined))
    if (raw === undefined && this.options.legacyDir !== undefined) {
      raw = await readFile(path.join(this.options.legacyDir, file), "utf8").catch(error => missingFile(error, undefined))
    }
    if (raw === undefined) return undefined

    const record = this.schema.parse(JSON.parse(raw))
    if (record.id !== id) throw new Error(`Batch record id "${record.id}" does not match "${id}"`)
    const { retentionMs } = this.options
    if (retentionMs !== undefined && Date.now() - Date.parse(record.createdAt) > retentionMs) {
      await this.remove(id)
      return undefined
    }
    return record
  }

  async list(): Promise<T[]> {
    const directories = [this.root]
    if (this.options.legacyDir !== undefined) directories.push(this.options.legacyDir)
    const ids = new Set<string>()
    for (const dir of directories) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(error => missingFile(error, []))
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".json")) ids.add(entry.name.slice(0, -5))
      }
    }
    const records: T[] = []
    for (const id of ids) {
      const record = await this.load(id)
      if (record !== undefined) records.push(record)
    }
    return records
  }

  async remove(id: string): Promise<void> {
    if (!isRecordId(id)) return
    const file = `${id}.json`
    // Remove the fallback first so a retry never reveals an older snapshot.
    if (this.options.legacyDir !== undefined) {
      await rm(path.join(this.options.legacyDir, file), { force: true })
    }
    await rm(path.join(this.root, file), { force: true })
  }
}

function isRecordId(id: string): boolean {
  return /^[a-z0-9_-]+$/i.test(id)
}

export class BatchStore {
  private readonly root: string

  constructor(opts: BatchStoreOptions) {
    this.root = path.join(opts.stateDir, "batches")
  }

  private dir(id: string): string {
    return path.join(this.root, id)
  }

  registry<T extends RegistryRecord>(
    schema: z.ZodType<T>,
    options: BatchRegistryOptions = {},
  ): BatchRegistry<T> {
    return new BatchRegistry(this.root, schema, options)
  }

  /** Persist a newly submitted batch: the handle, submit options, and the
   *  exact requests sent. Called once per submit — before any results exist. */
  async create(
    handle: BatchHandle,
    requests: readonly BatchRequest[],
    submitOptions?: BatchSubmitOptions,
  ): Promise<void> {
    const dir = this.dir(handle.id)
    await mkdir(dir, { recursive: true })
    await writeAtomic(
      path.join(dir, "manifest.json"),
      JSON.stringify({ handle, submitOptions }, null, 2),
    )
    const lines = requests.map(request => JSON.stringify(request))
    await writeAtomic(path.join(dir, "requests.jsonl"), lines.map(l => `${l}\n`).join(""))
  }

  /** Append newly landed results. Safe to call repeatedly as results arrive;
   *  `load` dedupes by `customId` so a re-appended result (after a crash and
   *  retry) doesn't produce two entries. */
  async appendResults(id: string, results: readonly BatchResult[]): Promise<void> {
    if (results.length === 0) return
    const dir = this.dir(id)
    await mkdir(dir, { recursive: true })
    const lines = results.map(result => `${JSON.stringify(result)}\n`).join("")
    await appendFile(path.join(dir, "results.jsonl"), lines, "utf8")
  }

  /** Load a batch's full record, or `undefined` if no manifest exists for it. */
  async load(id: string): Promise<BatchRecord | undefined> {
    const dir = this.dir(id)
    const manifestRaw = await readFile(path.join(dir, "manifest.json"), "utf8").catch(
      () => undefined,
    )
    if (manifestRaw === undefined) return undefined
    const manifest = manifestSchema.parse(JSON.parse(manifestRaw))

    const requestsRaw = await readFile(path.join(dir, "requests.jsonl"), "utf8").catch(() => "")
    const requests = parseJsonl(requestsRaw, batchRequestSchema)

    const resultsRaw = await readFile(path.join(dir, "results.jsonl"), "utf8").catch(() => "")
    const byCustomId = new Map<string, BatchResult>()
    for (const result of parseJsonl(resultsRaw, batchResultSchema)) {
      byCustomId.set(result.customId, result)
    }

    return {
      handle: manifest.handle,
      submitOptions: manifest.submitOptions,
      requests,
      results: Array.from(byCustomId.values()),
    }
  }

  /** All batch ids known to this store, most convenient for a caller doing
   *  `list().then(hs => hs.find(...))`-style lookups. */
  async list(): Promise<BatchHandle[]> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    const handles: BatchHandle[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const record = await this.load(entry.name)
      if (record) handles.push(record.handle)
    }
    return handles
  }
}
