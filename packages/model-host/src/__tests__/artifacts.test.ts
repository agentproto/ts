import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  ArtifactConflictError,
  ArtifactIntegrityError,
  ArtifactRepository,
  createMemoryObjectStore,
  type ObjectStore,
} from "../artifacts"
import { parseModelManifest } from "../manifest"

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const bytes = (s: string) => new TextEncoder().encode(s)

function setup() {
  const store = createMemoryObjectStore()
  let t = Date.UTC(2026, 11, 8)
  const repo = new ArtifactRepository({ store, addressPrefix: "store://refs", now: () => new Date((t += 60_000)) })
  return { store, repo }
}

async function readAll(it: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: string[] = []
  for await (const c of it) parts.push(new TextDecoder().decode(c, { stream: true }))
  return parts.join("")
}

describe("ArtifactRepository.put", () => {
  it("records address, sha256 and size of the bytes, and stores them by content", async () => {
    const { repo, store } = setup()
    const r = await repo.put({ name: "intent", version: "2", kind: "adapter", data: bytes("adapter-weights"), metadata: { base: "small-base" } })
    expect(r).toMatchObject({ name: "intent", version: "2", kind: "adapter", sha256: sha("adapter-weights"), sizeBytes: 15, metadata: { base: "small-base" } })
    expect(r.address).toBe(`store://refs/blobs/sha256/${sha("adapter-weights")}`)
    expect(await readAll(repo.open(r))).toBe("adapter-weights")
    expect([...store.objects.keys()].some(k => k.startsWith("tmp/"))).toBe(false)
  })

  it("hashes a streamed file chunk by chunk", async () => {
    const { repo } = setup()
    async function* gen() {
      yield bytes("aaa")
      yield bytes("bbb")
      yield bytes("ccc")
    }
    const r = await repo.put({ name: "m", version: "1", kind: "gguf", data: gen() })
    expect(r.sha256).toBe(sha("aaabbbccc"))
    expect(r.sizeBytes).toBe(9)
  })

  it("is idempotent for the same bytes and keeps the first record", async () => {
    const { repo } = setup()
    const a = await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("x") })
    const b = await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("x") })
    expect(b).toEqual(a)
  })

  it("refuses other bytes for a recorded (name, version, kind): versions are immutable", async () => {
    const { repo, store } = setup()
    await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("x") })
    const before = store.objects.size
    await expect(repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("y") })).rejects.toBeInstanceOf(ArtifactConflictError)
    expect(store.objects.size).toBe(before) // nothing left behind, not even a temp file
  })

  it("stores identical bytes of two versions once", async () => {
    const { repo, store } = setup()
    const a = await repo.put({ name: "m", version: "1", kind: "mlx", data: bytes("same") })
    const b = await repo.put({ name: "m", version: "2", kind: "mlx", data: bytes("same") })
    expect(b.address).toBe(a.address)
    expect([...store.objects.keys()].filter(k => k.startsWith("blobs/"))).toHaveLength(1)
  })

  it("rejects a name or version that could escape its prefix", async () => {
    const { repo } = setup()
    for (const bad of ["", "..", "a/b", "../x", ".hidden", "a b"]) {
      await expect(repo.put({ name: bad, version: "1", kind: "gguf", data: bytes("x") })).rejects.toBeInstanceOf(RangeError)
      await expect(repo.put({ name: "m", version: bad, kind: "gguf", data: bytes("x") })).rejects.toBeInstanceOf(RangeError)
    }
  })
})

describe("lookup, listing, rollback", () => {
  it("gets one record, lists every record of a name oldest first, and finds the previous version of a kind", async () => {
    const { repo } = setup()
    await repo.put({ name: "m", version: "1", kind: "adapter", data: bytes("a1") })
    await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("g1") })
    await repo.put({ name: "m", version: "2", kind: "adapter", data: bytes("a2") })
    await repo.put({ name: "other", version: "1", kind: "adapter", data: bytes("o") })
    expect((await repo.get("m", "2", "adapter"))?.sha256).toBe(sha("a2"))
    expect(await repo.get("m", "2", "gguf")).toBeUndefined()
    expect((await repo.list("m")).map(r => `${r.version}/${r.kind}`)).toEqual(["1/adapter", "1/gguf", "2/adapter"])
    expect((await repo.previous("m", "2", "adapter"))?.version).toBe("1")
    expect(await repo.previous("m", "1", "adapter")).toBeUndefined()
    expect(await repo.previous("m", "2", "gguf")).toBeUndefined()
  })
})

describe("integrity", () => {
  it("verify is true on intact bytes, false once altered or gone", async () => {
    const { repo, store } = setup()
    const r = await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("precious weights") })
    expect(await repo.verify(r)).toBe(true)
    const key = repo.keyOfAddress(r.address)
    store.objects.set(key, bytes("precious weighTs")) // same size, one byte flipped
    expect(await repo.verify(r)).toBe(false)
    store.objects.delete(key)
    expect(await repo.verify(r)).toBe(false)
  })

  it("open throws at the end of the stream when the bytes do not match the fingerprint", async () => {
    const { repo, store } = setup()
    const r = await repo.put({ name: "m", version: "1", kind: "gguf", data: bytes("0123456789") })
    store.objects.set(repo.keyOfAddress(r.address), bytes("0123456780"))
    await expect(readAll(repo.open(r))).rejects.toBeInstanceOf(ArtifactIntegrityError)
  })

  it("refuses an address of another repository", async () => {
    const { repo } = setup()
    expect(() => repo.keyOfAddress("s3://elsewhere/blobs/sha256/" + sha("x"))).toThrow(RangeError)
  })
})

describe("link with the model manifest", () => {
  it("a record becomes a manifest variant that parses", async () => {
    const { repo } = setup()
    const g = await repo.put({ name: "m", version: "2", kind: "gguf", data: bytes("gguf-bytes") })
    const variant = repo.manifestVariant(g, { quantization: "q4_k_m", outputContractVersion: "1" })
    const manifest = parseModelManifest({ alias: "m", current: { version: "2", formats: { gguf: variant } } })
    expect(manifest.current.formats.gguf).toMatchObject({ address: g.address, sha256: g.sha256, sizeBytes: 10 })
  })
})

describe("a store is only a port", () => {
  it("works over any ObjectStore, here one that counts its calls", async () => {
    const inner = createMemoryObjectStore()
    const calls: string[] = []
    const spy: ObjectStore = {
      put: (k, d) => (calls.push(`put`), inner.put(k, d)),
      get: k => inner.get(k),
      head: k => inner.head(k),
      copy: (a, b) => (calls.push("copy"), inner.copy(a, b)),
      delete: k => inner.delete(k),
      list: p => inner.list(p),
    }
    const repo = new ArtifactRepository({ store: spy })
    await repo.put({ name: "m", version: "1", kind: "adapter", data: bytes("z") })
    expect(calls).toEqual(["put", "copy", "put"]) // temp object, content key, record
  })
})
