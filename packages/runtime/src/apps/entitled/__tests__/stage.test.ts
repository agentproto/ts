import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { packApp } from "@agentproto/app"
import { RENAMED_APPS } from "@agentproto/apps"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { DownloadRefusedError, downloadTo } from "../../remote-install.js"
import type { PublisherCatalog } from "../check.js"
import { stageEntitledApp } from "../stage.js"
import { createEntitlementStore, type EntitlementStore } from "../store.js"
import { APP, CATALOG, catalogOf, mint, paidEntry, signer } from "./fixtures.js"

const realFetch = fetch
const acme = signer("acme-1")
const token = mint(acme)
const HOME = "https://apps.acme.example"
const PACKAGE = `${HOME}/reports.agentapp`

/** One real server stands for every https origin: requests are sent to it with
 *  the origin they were meant for, so what is recorded is what left. */
describe("stageEntitledApp", () => {
  let root: string
  let appsDir: string
  let store: EntitlementStore
  let usual: { bundle: Buffer; sha256: string }
  let bundle: Buffer
  let sha256: string
  let server: Server
  let fetchImpl: typeof fetch
  let seen: { url: string; authorization: string | undefined }[]
  let routes: Record<string, { status: number; location?: string }>
  let fixtureDir: string

  async function packed(id: string, version: string): Promise<{ bundle: Buffer; sha256: string }> {
    const app = await mkdtemp(join(fixtureDir, "app-"))
    await mkdir(join(app, ".agentproto"))
    await writeFile(join(app, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${id}"\nname: Reports\nversion: ${version}\ndescription: Reports.\n---\n`)
    const { file, manifest } = await packApp({ appDir: app, out: `${app}.agentapp` })
    return { bundle: await readFile(file), sha256: manifest.sha256 }
  }

  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "entitled-app-"))
    usual = await packed(APP, "2.0.0")
    server = createServer((req, res) => {
      const url = `${String(req.headers["x-test-origin"])}${req.url}`
      seen.push({ url, authorization: req.headers.authorization })
      const route = routes[url]
      if (route === undefined) res.writeHead(404).end()
      else if (route.location !== undefined) res.writeHead(route.status, { location: route.location }).end("moved")
      else res.writeHead(route.status).end(route.status === 200 ? bundle : "no")
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    const { port } = server.address() as AddressInfo
    fetchImpl = (async (input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers)
      headers.set("x-test-origin", input.origin)
      return realFetch(`http://127.0.0.1:${port}${input.pathname}${input.search}`, { ...init, headers })
    }) as typeof fetch
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(fixtureDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "entitled-stage-"))
    appsDir = join(root, "apps")
    store = createEntitlementStore(join(root, "entitlements"))
    await store.writePublisherKeys(CATALOG, [acme.key])
    await store.writeToken(APP, token)
    seen = []
    routes = { [PACKAGE]: { status: 200 } }
    ;({ bundle, sha256 } = usual)
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  })

  const listing = (url: string = PACKAGE, sha = sha256): PublisherCatalog =>
    catalogOf([acme], { entries: [paidEntry({ source: { kind: "agentapp", url, sha256: sha, version: "2.0.0", archiveSha256: fileSha() } })] })
  const fileSha = () => createHash("sha256").update(bundle).digest("hex")
  const stage = (catalog: PublisherCatalog = listing()) => stageEntitledApp({ appsDir, appId: APP, catalog }, { store, fetchImpl })
  const bearer = `Bearer ${token}`
  const sent = () => seen.map(s => [s.url, s.authorization === bearer ? "entitlement" : s.authorization])

  it("sends the entitlement to the origin of the catalog and stages the package", async () => {
    const result = await stage()
    if (!result.ok) throw new Error("refused")
    expect(sent()).toEqual([[PACKAGE, "entitlement"]])
    expect(existsSync(join(result.staged.tmpDir, ".agentproto", "APP.md"))).toBe(true)
    expect(result.staged.source).toMatchObject({ kind: "agentapp", sha256 })
    await result.staged.discard()
  })

  it.each([
    ["another host", "https://cdn.example"],
    ["another port", "https://apps.acme.example:8443"],
    ["a subdomain", "https://files.apps.acme.example"],
    ["the parent domain", "https://acme.example"],
  ])("sends nothing to %s, listed or redirected to", async (_name, origin) => {
    const target = `${origin}/pkg.agentapp`
    routes[target] = { status: 200 }
    expect((await stage(listing(target))).ok).toBe(true)
    expect(sent()).toEqual([[target, undefined]])

    seen = []
    routes[PACKAGE] = { status: 302, location: target }
    expect((await stage()).ok).toBe(true)
    expect(sent()).toEqual([
      [PACKAGE, "entitlement"],
      [target, undefined],
    ])
  })

  it("keeps the entitlement on a redirect within the origin", async () => {
    routes[PACKAGE] = { status: 307, location: "/v2/reports.agentapp" }
    routes[`${HOME}/v2/reports.agentapp`] = { status: 200 }
    expect((await stage()).ok).toBe(true)
    expect(sent().map(s => s[1])).toEqual(["entitlement", "entitlement"])
  })

  it("does not send it again when a redirect comes back to the origin", async () => {
    routes[PACKAGE] = { status: 302, location: "https://cdn.example/x" }
    routes["https://cdn.example/x"] = { status: 302, location: `${HOME}/back` }
    routes[`${HOME}/back`] = { status: 200 }
    expect((await stage()).ok).toBe(true)
    expect(sent().map(s => s[1])).toEqual(["entitlement", undefined, undefined])
  })

  it.each(["http://apps.acme.example/reports.agentapp", "file:///etc/hosts", "https://user:pass@apps.acme.example/x", "https://"])(
    "does not follow a redirect to %s",
    async location => {
      routes[PACKAGE] = { status: 302, location }
      await expect(stage()).rejects.toThrow(/only downloaded over https/)
      expect(seen).toHaveLength(1)
      expect(await readdir(appsDir)).toEqual([])
    },
  )

  it("gives up on a redirect loop", async () => {
    routes[PACKAGE] = { status: 302, location: PACKAGE }
    await expect(stage()).rejects.toThrow(/too many times/)
    expect(seen).toHaveLength(6)
  })

  it.each([`http://apps.acme.example/reports.agentapp`, "file:///tmp/reports.agentapp"])("requests nothing from %s", async url => {
    await expect(stage(listing(url))).rejects.toThrow(/not served over https/)
    expect(seen).toEqual([])
    expect(existsSync(appsDir)).toBe(false)
  })

  it("a refusal requests and writes nothing", async () => {
    await store.removeToken(APP)
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-required" } })
    await store.writeToken(APP, mint(signer("acme-1")))
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
    await store.writeToken(APP, mint(acme, { updatesUntil: 1_800_000_000 }))
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-version-not-covered" } })
    expect(seen).toEqual([])
    expect(existsSync(appsDir)).toBe(false)
  })

  it("a requirement this version does not know stops an installation and an update: nothing requested, nothing written", async () => {
    await store.writeToken(APP, mint(acme, { req: ["phase-of-the-moon"] }))
    const refused = { ok: false, refusal: { appId: APP, code: "entitlement-unsupported", reason: expect.stringMatching(/update agentproto/) } }
    expect(await stage()).toEqual(refused)
    expect(existsSync(appsDir)).toBe(false)

    // The update of an app installed with a usual entitlement: it stays as it is.
    await store.writeToken(APP, token)
    const first = await stage()
    if (!first.ok) throw new Error("refused")
    const installed = join(appsDir, first.staged.slug)
    await rename(first.staged.tmpDir, installed)
    const files = await readdir(appsDir, { recursive: true })
    const appMd = await readFile(join(installed, ".agentproto", "APP.md"), "utf8")
    await store.writeToken(APP, mint(acme, { req: ["phase-of-the-moon"] }))
    seen = []
    expect(await stage()).toEqual(refused)
    expect(seen).toEqual([])
    expect(await readdir(appsDir, { recursive: true })).toEqual(files)
    expect(await readFile(join(installed, ".agentproto", "APP.md"), "utf8")).toBe(appMd)
  })

  it("a package that is not the listed one is refused and leaves nothing", async () => {
    await expect(stage(listing(PACKAGE, "b".repeat(64)))).rejects.toThrow(/digest mismatch/)
    expect(await readdir(appsDir)).toEqual([])
  })

  it("a file that is not the listed one is refused before it is opened, paid or free", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => fetchImpl(new URL(url), init))
    const catalog = listing()
    // Not even an archive: opening it would fail with another message.
    bundle = Buffer.from("not the listed file")
    for (const c of [catalog, free(catalog)]) {
      await expect(stage(c)).rejects.toThrow(/but the file is [0-9a-f]{64}\. It was not opened, and nothing was installed/)
      expect(await readdir(appsDir)).toEqual([])
    }
  })

  it("a paid package without archiveSha256 is not even asked for; a free one is, as before", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => fetchImpl(new URL(url), init))
    const catalog = listing()
    const without = { ...catalog, entries: catalog.entries.map(e => ({ ...e, source: { kind: "agentapp" as const, url: PACKAGE, sha256, version: "2.0.0" } })) }
    await expect(stage(without)).rejects.toThrow(/gives no archiveSha256/)
    expect([seen, existsSync(appsDir)]).toEqual([[], false])
    expect((await stage(free(without))).ok).toBe(true)
  })

  /** The app is listed for free: the same package, asked for without an entitlement. */
  const free = (catalog: PublisherCatalog): PublisherCatalog => ({ ...catalog, entries: catalog.entries.map(({ entitlement: _paid, ...entry }) => entry) })

  it.each([
    ["another app", "@acme/other", "2.0.0"],
    ["another version", APP, "2.0.1"],
  ])("a package with the listed digest that is %s is refused and leaves nothing, paid or free", async (_name, id, version) => {
    ;({ bundle, sha256 } = await packed(id, version))
    // A free package is asked for with a plain fetch: sent to the same server.
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => fetchImpl(new URL(url), init))
    for (const catalog of [listing(), free(listing())]) {
      await expect(stage(catalog)).rejects.toThrow(`the catalog announces "${APP}" 2.0.0 for ${PACKAGE}, but the package is "${id}" ${version}`)
      expect(await readdir(appsDir)).toEqual([])
    }
    expect(sent()).toEqual([[PACKAGE, "entitlement"], [PACKAGE, undefined]])
  })

  it("a package under the former id of a renamed app is still that app", async () => {
    const [former, current] = Object.entries(RENAMED_APPS)[0] as [string, string]
    ;({ bundle, sha256 } = await packed(former, "2.0.0"))
    await store.writeToken(current, mint(acme, { app: current }))
    const catalog = catalogOf([acme], { entries: listing().entries.map(entry => ({ ...entry, appId: current })) })
    expect(await stageEntitledApp({ appsDir, appId: current, catalog }, { store, fetchImpl })).toMatchObject({ ok: true, staged: { source: { sha256 } } })
  })

  it.each([401, 403] as const)("a %d is a typed error that names neither the token nor the redirect", async status => {
    routes[PACKAGE] = { status: 302, location: "https://cdn.example/x?signature=s3cret" }
    routes["https://cdn.example/x?signature=s3cret"] = { status }
    const err = await stage().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DownloadRefusedError)
    expect(err).toMatchObject({ status, url: PACKAGE, message: expect.stringContaining(`download of ${PACKAGE} failed: HTTP ${status}. The publisher did not accept the entitlement`) })
    expect(String(err)).not.toMatch(/s3cret|cdn\.example/)
    expect(await store.readToken(APP)).toEqual({ status: "ok", token })
    expect(await readdir(appsDir)).toEqual([])
  })

  it("a plain download gets the same typed error, and other failures the usual one", async () => {
    const answer = (status: number) => async () => new Response("no", { status })
    const dest = join(root, "x")
    await expect(downloadTo(PACKAGE, dest, answer(401))).rejects.toBeInstanceOf(DownloadRefusedError)
    const other = await downloadTo(PACKAGE, dest, answer(500)).catch((e: unknown) => e)
    expect(other).not.toBeInstanceOf(DownloadRefusedError)
    expect(other).toMatchObject({ message: `download of ${PACKAGE} failed: HTTP 500` })
  })
})
