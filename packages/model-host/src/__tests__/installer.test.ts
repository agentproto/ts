import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  FingerprintMismatchError,
  fetchDownloader,
  installModel,
  readInstallState,
  registerLocalEndpoint,
  rollbackModel,
} from "../installer"
import { parseModelManifest } from "../manifest"

const sha = (b: string) => createHash("sha256").update(b).digest("hex")
const FILES: Record<string, string> = { "/v1/m.gguf": "weights-one", "/v2/m.gguf": "weights-two", "/v3/m.gguf": "weights-three" }

let server: Server
let base: string
let root: string
let hits: string[]

beforeAll(async () => {
  hits = []
  server = createServer((req, res) => {
    hits.push(req.url ?? "")
    const body = FILES[req.url ?? ""]
    if (body === undefined) {
      res.statusCode = 404
      res.end()
    } else res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mh-install-"))
  hits.length = 0
})
afterEach(() => rm(root, { recursive: true, force: true }))

const manifest = (v: "1" | "2" | "3", content = FILES[`/v${v}/m.gguf`]!) =>
  parseModelManifest({
    alias: "chat",
    current: {
      version: v,
      formats: {
        gguf: {
          address: `${base}/v${v}/m.gguf`,
          sha256: sha(content),
          sizeBytes: content.length,
          quantization: "q4",
          outputContractVersion: "1",
        },
      },
    },
  })
const device = { appleSilicon: false }

describe("installModel", () => {
  it("downloads, verifies and records the install", async () => {
    const r = await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    expect(r.decision.action).toBe("install")
    expect(await readFile(r.state!.current.path, "utf8")).toBe("weights-one")
    expect((await readInstallState(root, "chat"))?.current.version).toBe("1")
  })

  it("does not download again when up to date", async () => {
    await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    hits.length = 0
    const r = await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    expect(r.decision.action).toBe("none")
    expect(hits).toEqual([])
  })

  it("keeps the old version on disk when updating, and drops the one before", async () => {
    const r1 = await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    const r2 = await installModel({ root, manifest: manifest("2"), device, downloader: fetchDownloader })
    expect(r2.state!.previous?.version).toBe("1")
    expect(existsSync(r1.state!.current.path)).toBe(true)
    const r3 = await installModel({ root, manifest: manifest("3"), device, downloader: fetchDownloader })
    expect(r3.state!.previous?.version).toBe("2")
    expect(existsSync(r1.state!.current.path)).toBe(false)
    expect(existsSync(r2.state!.current.path)).toBe(true)
  })

  it("rejects a wrong fingerprint and leaves disk unchanged", async () => {
    await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    await expect(
      installModel({ root, manifest: manifest("2", "something else"), device, downloader: fetchDownloader }),
    ).rejects.toBeInstanceOf(FingerprintMismatchError)
    const st = await readInstallState(root, "chat")
    expect(st?.current.version).toBe("1")
    expect(existsSync(join(root, "chat", "2", "m.gguf.part"))).toBe(false)
    expect(existsSync(join(root, "chat", "2", "m.gguf"))).toBe(false)
  })

  it("fails on a missing file without touching state", async () => {
    const m = parseModelManifest({
      alias: "chat",
      current: {
        version: "9",
        formats: { gguf: { address: `${base}/nope.gguf`, sha256: sha("x"), sizeBytes: 1, quantization: "q4", outputContractVersion: "1" } },
      },
    })
    await expect(installModel({ root, manifest: m, device, downloader: fetchDownloader })).rejects.toThrow(/404/)
    expect(await readInstallState(root, "chat")).toBeUndefined()
  })

  it("refuses when no variant fits the device", async () => {
    const r = await installModel({
      root,
      manifest: manifest("1"),
      device: { appleSilicon: true, supportedFormats: ["mlx"] },
      downloader: fetchDownloader,
    })
    expect(r.decision.action).toBe("refuse")
    expect(hits).toEqual([])
  })
})

describe("rollbackModel", () => {
  it("swaps current and previous", async () => {
    await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    await installModel({ root, manifest: manifest("2"), device, downloader: fetchDownloader })
    const s = await rollbackModel(root, "chat")
    expect(s.current.version).toBe("1")
    expect(s.previous?.version).toBe("2")
  })
  it("throws without a previous version", async () => {
    await installModel({ root, manifest: manifest("1"), device, downloader: fetchDownloader })
    await expect(rollbackModel(root, "chat")).rejects.toThrow(/no previous/)
  })
})

describe("registerLocalEndpoint", () => {
  it("creates the file, then replaces by id and keeps other entries", async () => {
    const file = join(root, "sub", "llm-endpoints.json")
    await registerLocalEndpoint(file, { id: "local-chat", baseUrl: "http://127.0.0.1:8081/v1", connector: "llama-server" })
    await writeFile(
      file,
      JSON.stringify({ endpoints: [{ id: "other", kind: "openai", baseUrl: "http://x/v1", apiKeyEnv: "K" }, ...JSON.parse(await readFile(file, "utf8")).endpoints] }),
    )
    await registerLocalEndpoint(file, { id: "local-chat", baseUrl: "http://127.0.0.1:8082/v1", connector: "llama-server" })
    const doc = JSON.parse(await readFile(file, "utf8"))
    expect(doc.endpoints).toHaveLength(2)
    expect(doc.endpoints[0].apiKeyEnv).toBe("K")
    expect(doc.endpoints[1]).toEqual({ id: "local-chat", kind: "openai", baseUrl: "http://127.0.0.1:8082/v1", connector: "llama-server" })
  })
})
