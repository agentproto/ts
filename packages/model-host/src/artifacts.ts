/**
 * Artifact reference repository (Node only; import from "@agentproto/model-host/artifacts").
 *
 * The one place the weight files of a model version live, as a registry of
 * (name, version, kind) -> address + sha256 + size, over an `ObjectStore` port.
 * Files are stored by content (`blobs/sha256/<hex>`), so the same bytes are kept
 * once; a version is immutable once recorded. No S3 client lives here: a real
 * bucket is an `ObjectStore` adapter, and tests use `createMemoryObjectStore`.
 */
import { createHash, randomUUID } from "node:crypto"
import type { ManifestVariant } from "./manifest"

export type ArtifactKind = "adapter" | "merged" | "safetensors" | "gguf" | "mlx"

/** The storage port: the five operations a bucket offers, over opaque string keys. */
export interface ObjectStore {
  /** Writes `data` at `key`, replacing any object there. */
  put(key: string, data: AsyncIterable<Uint8Array> | Uint8Array): Promise<void>
  /** Streams the object; rejects with `ObjectNotFoundError` when absent. */
  get(key: string): AsyncIterable<Uint8Array>
  /** Size in bytes, or undefined when absent. */
  head(key: string): Promise<{ size: number } | undefined>
  copy(from: string, to: string): Promise<void>
  delete(key: string): Promise<void>
  /** Keys starting with `prefix`, sorted. */
  list(prefix: string): Promise<string[]>
}

export class ObjectNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`object not found: ${key}`)
    this.name = "ObjectNotFoundError"
  }
}

/** A version already holds other bytes for this kind: versions are immutable. */
export class ArtifactConflictError extends Error {
  constructor(
    readonly name: string,
    readonly version: string,
    readonly kind: ArtifactKind,
    readonly storedSha256: string,
    readonly givenSha256: string,
  ) {
    super(`${name}@${version} ${kind} already recorded with sha256 ${storedSha256}, got ${givenSha256}`)
    this.name = "ArtifactConflictError"
  }
}

/** The bytes read back do not match the recorded fingerprint. */
export class ArtifactIntegrityError extends Error {
  constructor(
    readonly address: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`integrity check failed for ${address}: expected ${expected}, got ${actual}`)
    this.name = "ArtifactIntegrityError"
  }
}

export interface ArtifactRecord {
  name: string
  version: string
  kind: ArtifactKind
  /** Where the bytes are: `<addressPrefix>/blobs/sha256/<hex>`. */
  address: string
  sha256: string
  sizeBytes: number
  /** ISO-8601 instant the record was written. */
  createdAt: string
  /** Free-form provenance (base model, training run, ...). Never read by the repository. */
  metadata?: Readonly<Record<string, string>>
}

export interface PutArtifactInput {
  name: string
  version: string
  kind: ArtifactKind
  data: AsyncIterable<Uint8Array> | Uint8Array
  metadata?: Readonly<Record<string, string>>
}

export interface ArtifactRepositoryOptions {
  store: ObjectStore
  /** Prefix of the addresses handed out, e.g. `s3://bucket` or `store://artifacts`. Default `store://artifacts`. */
  addressPrefix?: string
  /** Injected clock; default `new Date()`. */
  now?: () => Date
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const sha256Re = /^[0-9a-f]{64}$/

function segment(label: string, value: string): string {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new RangeError(`invalid ${label} "${value}": letters, digits, ".", "_", "-" only (max 128, no leading separator)`)
  }
  return value
}

async function* chunks(data: AsyncIterable<Uint8Array> | Uint8Array): AsyncIterable<Uint8Array> {
  if (data instanceof Uint8Array) yield data
  else yield* data
}

export class ArtifactRepository {
  private readonly store: ObjectStore
  private readonly prefix: string
  private readonly now: () => Date

  constructor(opts: ArtifactRepositoryOptions) {
    this.store = opts.store
    this.prefix = (opts.addressPrefix ?? "store://artifacts").replace(/\/+$/, "")
    this.now = opts.now ?? (() => new Date())
  }

  private blobKey(sha256: string): string {
    return `blobs/sha256/${sha256}`
  }

  private recordKey(name: string, version: string, kind: ArtifactKind): string {
    return `records/${segment("name", name)}/${segment("version", version)}/${kind}.json`
  }

  /** The object key behind an address of this repository; throws for a foreign address. */
  keyOfAddress(address: string): string {
    if (!address.startsWith(`${this.prefix}/`)) throw new RangeError(`address ${address} is not of this repository (${this.prefix})`)
    return address.slice(this.prefix.length + 1)
  }

  /**
   * Stores the bytes and records (name, version, kind). The bytes are hashed as they stream into a temporary
   * object, then kept under their content key (an identical file already there is not stored twice).
   * Idempotent for the same bytes; other bytes for an existing (name, version, kind) throw `ArtifactConflictError`.
   */
  async put(input: PutArtifactInput): Promise<ArtifactRecord> {
    const recordKey = this.recordKey(input.name, input.version, input.kind)
    const hash = createHash("sha256")
    let size = 0
    const tmp = `tmp/${randomUUID()}`
    await this.store.put(
      tmp,
      (async function* () {
        for await (const c of chunks(input.data)) {
          hash.update(c)
          size += c.byteLength
          yield c
        }
      })(),
    )
    const sha256 = hash.digest("hex")
    try {
      const existing = await this.readRecord(recordKey)
      if (existing) {
        if (existing.sha256 !== sha256) throw new ArtifactConflictError(input.name, input.version, input.kind, existing.sha256, sha256)
        return existing
      }
      const blob = this.blobKey(sha256)
      if (await this.store.head(blob)) await this.store.delete(tmp)
      else await this.store.copy(tmp, blob).then(() => this.store.delete(tmp))
      const record: ArtifactRecord = {
        name: input.name,
        version: input.version,
        kind: input.kind,
        address: `${this.prefix}/${blob}`,
        sha256,
        sizeBytes: size,
        createdAt: this.now().toISOString(),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      }
      await this.store.put(recordKey, new TextEncoder().encode(JSON.stringify(record)))
      return record
    } finally {
      await this.store.delete(tmp)
    }
  }

  private async readRecord(key: string): Promise<ArtifactRecord | undefined> {
    if (!(await this.store.head(key))) return undefined
    const parts: Uint8Array[] = []
    for await (const c of this.store.get(key)) parts.push(c)
    return JSON.parse(new TextDecoder().decode(Buffer.concat(parts))) as ArtifactRecord
  }

  get(name: string, version: string, kind: ArtifactKind): Promise<ArtifactRecord | undefined> {
    return this.readRecord(this.recordKey(name, version, kind))
  }

  /** Every record of `name` (all versions and kinds), oldest first. */
  async list(name: string): Promise<ArtifactRecord[]> {
    const keys = (await this.store.list(`records/${segment("name", name)}/`)).filter(k => k.endsWith(".json"))
    const out: ArtifactRecord[] = []
    for (const k of keys) {
      const r = await this.readRecord(k)
      if (r) out.push(r)
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.version.localeCompare(b.version))
  }

  /** The version recorded just before `version` for this kind (the one kept for rollback), by record time. */
  async previous(name: string, version: string, kind: ArtifactKind): Promise<ArtifactRecord | undefined> {
    const same = (await this.list(name)).filter(r => r.kind === kind)
    const i = same.findIndex(r => r.version === version)
    return i > 0 ? same[i - 1] : undefined
  }

  /**
   * Streams the bytes of a record. The sha256 is computed as they pass; at the end a mismatch throws
   * `ArtifactIntegrityError`, so a consumer that finishes reading without an error holds exactly the recorded bytes.
   */
  async *open(record: Pick<ArtifactRecord, "address" | "sha256">): AsyncIterable<Uint8Array> {
    if (!sha256Re.test(record.sha256)) throw new RangeError("invalid sha256")
    const hash = createHash("sha256")
    for await (const c of this.store.get(this.keyOfAddress(record.address))) {
      hash.update(c)
      yield c
    }
    const actual = hash.digest("hex")
    if (actual !== record.sha256) throw new ArtifactIntegrityError(record.address, record.sha256, actual)
  }

  /** Re-reads the stored bytes and compares them with the record: true when intact, false when altered or gone. */
  async verify(record: Pick<ArtifactRecord, "address" | "sha256" | "sizeBytes">): Promise<boolean> {
    try {
      let size = 0
      for await (const c of this.open(record)) size += c.byteLength
      return size === record.sizeBytes
    } catch (e) {
      if (e instanceof ArtifactIntegrityError || e instanceof ObjectNotFoundError) return false
      throw e
    }
  }

  /** A manifest variant (see `ModelManifest`) from a record: the caller adds what the repository does not know. */
  manifestVariant(record: ArtifactRecord, extra: { quantization: string; outputContractVersion: string }): ManifestVariant {
    return { address: record.address, sha256: record.sha256, sizeBytes: record.sizeBytes, ...extra }
  }
}

/** A fake bucket in memory, for tests and local wiring. */
export function createMemoryObjectStore(): ObjectStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()
  return {
    objects,
    async put(key, data) {
      const parts: Uint8Array[] = []
      for await (const c of chunks(data)) parts.push(c)
      objects.set(key, new Uint8Array(Buffer.concat(parts)))
    },
    async *get(key) {
      const v = objects.get(key)
      if (!v) throw new ObjectNotFoundError(key)
      // two chunks, so a reader really streams
      const mid = Math.floor(v.byteLength / 2)
      yield v.slice(0, mid)
      yield v.slice(mid)
    },
    async head(key) {
      const v = objects.get(key)
      return v ? { size: v.byteLength } : undefined
    },
    async copy(from, to) {
      const v = objects.get(from)
      if (!v) throw new ObjectNotFoundError(from)
      objects.set(to, v.slice())
    },
    async delete(key) {
      objects.delete(key)
    },
    async list(prefix) {
      return [...objects.keys()].filter(k => k.startsWith(prefix)).sort()
    },
  }
}
