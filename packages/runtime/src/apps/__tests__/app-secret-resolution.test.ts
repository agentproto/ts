import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import matter from "gray-matter"
import { MemoryStore } from "@agentproto/auth"
import { defineApp, loadAppBundledTools } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { createAppRegistry } from "../registry.js"
import { performExposedToolCall, resolveAppToolsForWorkflow } from "../tools.js"
import { runTool } from "@agentproto/driver"
import {
  appSecretRef,
  createStoreAppSecretSource,
  fingerprintSecret,
  type AppSecretAuditLine,
  type AppSecretSource,
} from "../secret-resolution.js"

const APP_ID = "@test/vault-app"
const SLUG = "ACME_KEY"
const VALUE = "acme-key-value-7f3a91c2e5d84b06"
const TOOL = "vault.ping"

async function writeManifest(dir: string, kind: "tools" | "drivers", id: string, file: string, data: Record<string, unknown>) {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

async function buildApp(baseDir: string, opts: { declareSecret: boolean }): Promise<string> {
  const dir = await mkdtemp(join(baseDir, "app-"))
  await defineApp({
    id: APP_ID,
    name: APP_ID,
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "Worker.",
          model: "claude-sonnet-5",
          workflows: [{ ref: "ping-flow" }],
        }),
        body: "Work.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "ping-flow",
        name: "Ping",
        description: "Pings.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "s", kind: "tool", tool: TOOL }],
      }),
    ],
  }).emit(dir)

  const appMd = join(dir, ".agentproto", "APP.md")
  const yaml = [
    ...(opts.declareSecret ? ["requires:", `  secrets: [${SLUG}]`] : []),
    "exposes:",
    "  prefix: vault",
    "  tools:",
    `    - { id: ${TOOL}, access: read, description: "Ping with a stored secret." }`,
  ].join("\n")
  await writeFile(appMd, (await readFile(appMd, "utf8")).replace(/^---\n/, `---\n${yaml}\n`), "utf8")

  await writeManifest(dir, "tools", TOOL, "TOOL.md", {
    schema: "agentproto/tool/v1",
    id: TOOL,
    name: TOOL,
    description: "Ping tool.",
    version: "1.0.0",
    inputs: { type: "object", properties: {} },
    outputs: { type: "object", properties: { ok: { type: "boolean" } } },
  })
  await writeManifest(dir, "drivers", `${TOOL}-http`, "DRIVER.md", {
    schema: "agentproto/driver/v1",
    id: `${TOOL}-http`,
    name: "vault http driver",
    description: "HTTP ping driver.",
    version: "1.0.0",
    kind: "http",
    auth: { state: { env: [SLUG] } },
    implements: [{ tool: TOOL, version: "1.0.0", metadata: { http: { endpoint: "/ping", method: "GET" } } }],
    metadata: {
      http: {
        baseUrl: "https://api.example.invalid",
        defaultHeaders: { Authorization: `Bearer \${secrets.${SLUG}}` },
      },
    },
  })
  return dir
}

function registryFor(dir: string) {
  const registry = createAppRegistry({ persist: false })
  registry.upsertApp({
    appId: APP_ID,
    name: APP_ID,
    version: "0.1.0",
    description: "Vault app.",
    dir,
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
    exposes: { prefix: "vault", agents: [], workflows: [], tools: [{ id: TOOL, access: "read", description: "Ping." }] },
  })
  return registry
}

function textOf(res: unknown): string {
  return (res as { content: Array<{ text: string }> }).content.map(c => c.text).join("\n")
}

async function readTree(dir: string): Promise<string> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(await readFile(join(entry.parentPath, entry.name), "utf8"))
  }
  return out.join("\n")
}

describe("app tool secret resolution from a stored source", () => {
  let root: string
  let originalFetch: typeof globalThis.fetch
  let seenAuth: string[]
  let store: MemoryStore
  let auditPath: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), ".tmp-app-secret-resolution-"))
    auditPath = join(root, "audit.jsonl")
    store = new MemoryStore()
    seenAuth = []
    originalFetch = globalThis.fetch
    delete process.env[SLUG]
    globalThis.fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenAuth.push(headers.Authorization ?? "")
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
    }) as typeof globalThis.fetch
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    delete process.env[SLUG]
    await rm(root, { recursive: true, force: true })
  })

  const call = (dir: string, appSecrets: AppSecretSource) =>
    performExposedToolCall(registryFor(dir), { appId: APP_ID, id: TOOL, args: {} }, { appSecrets })

  it("loads the driver's auth.state.env onto the handle", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    const { drivers } = await loadAppBundledTools(dir)
    expect(drivers[0]?.auth?.state?.env).toEqual([SLUG])
  })

  it("hands a stored secret to the tool with no daemon env var", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })
    expect(process.env[SLUG]).toBeUndefined()

    const res = await call(dir, createStoreAppSecretSource({ store, auditPath }))

    expect((res as { isError?: boolean }).isError).not.toBe(true)
    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
  })

  it("never shows the value in manifests, audit, tool output or errors", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })
    const ok = await call(dir, createStoreAppSecretSource({ store, auditPath }))

    const emptyStore = new MemoryStore()
    const failed = await call(dir, createStoreAppSecretSource({ store: emptyStore, auditPath }))
    expect((failed as { isError?: boolean }).isError).toBe(true)

    const everything = [textOf(ok), textOf(failed), await readFile(auditPath, "utf8"), await readTree(dir)].join("\n")
    expect(everything).not.toContain(VALUE)
  })

  it("fails with an error naming the slug when no source resolves it", async () => {
    const dir = await buildApp(root, { declareSecret: true })

    const res = await call(dir, createStoreAppSecretSource({ store, auditPath }))

    expect((res as { isError?: boolean }).isError).toBe(true)
    expect(textOf(res)).toContain(SLUG)
    expect(textOf(res)).toContain(APP_ID)
    expect(seenAuth).toEqual([])
  })

  it("falls back to the daemon environment by default, auditing it and warning once", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    process.env[SLUG] = VALUE
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const source = createStoreAppSecretSource({ store, auditPath })

    await call(dir, source)
    await call(dir, source)

    expect(seenAuth).toEqual([`Bearer ${VALUE}`, `Bearer ${VALUE}`])
    const lines = (await readFile(auditPath, "utf8")).trim().split("\n").map(l => JSON.parse(l) as AppSecretAuditLine)
    expect(lines).toHaveLength(2)
    expect(lines.every(l => l.event === "app-secret.resolve" && l.source === "env")).toBe(true)
    expect(warn.mock.calls.filter(c => String(c[0]).includes(`'${SLUG}'`))).toHaveLength(1)
    warn.mockRestore()
  })

  it("prefers the stored value over the environment", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    process.env[SLUG] = "env-value-should-lose"
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })

    await call(dir, createStoreAppSecretSource({ store, auditPath }))

    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
  })

  it("refuses the environment when the fallback is switched off with =0", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    process.env[SLUG] = VALUE
    vi.stubEnv("AGENTPROTO_APP_SECRETS_ENV_FALLBACK", "0")

    const res = await call(dir, createStoreAppSecretSource({ store, auditPath }))
    vi.unstubAllEnvs()

    expect((res as { isError?: boolean }).isError).toBe(true)
    expect(textOf(res)).toContain(SLUG)
    expect(seenAuth).toEqual([])
  })

  it("resolves the same secret for a workflow tool step", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })
    const source = createStoreAppSecretSource({ store, auditPath })

    const reg = await resolveAppToolsForWorkflow(registryFor(dir), "ping-flow", join(dir, ".agentproto", "workflows", "ping-flow", "WORKFLOW.md"), { appSecrets: source })
    expect(reg).toBeDefined()
    await runTool({ tool: reg!.tools[TOOL]!, candidates: reg!.candidates, input: {} })

    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
    const log = await readFile(auditPath, "utf8")
    expect(log).toContain(fingerprintSecret(VALUE))
    expect(log).not.toContain(VALUE)
  })

  it("fails a workflow tool step naming the slug when nothing resolves it", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    vi.stubEnv("AGENTPROTO_APP_SECRETS_ENV_FALLBACK", "0")
    const source = createStoreAppSecretSource({ store, auditPath })

    const reg = await resolveAppToolsForWorkflow(registryFor(dir), "ping-flow", join(dir, ".agentproto", "workflows", "ping-flow", "WORKFLOW.md"), { appSecrets: source })
    await expect(runTool({ tool: reg!.tools[TOOL]!, candidates: reg!.candidates, input: {} })).rejects.toThrow(SLUG)
    vi.unstubAllEnvs()
    expect(seenAuth).toEqual([])
  })

  it("writes one audit line per resolution with app, slug and a value fingerprint", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })

    await call(dir, createStoreAppSecretSource({ store, auditPath }))

    const lines = (await readFile(auditPath, "utf8")).trim().split("\n").map(l => JSON.parse(l) as AppSecretAuditLine)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: "app-secret.resolve",
      app: APP_ID,
      slug: SLUG,
      tool: TOOL,
      source: "store",
      fingerprint: fingerprintSecret(VALUE),
    })
    expect(lines[0]?.fingerprint).toHaveLength(12)
    expect(fingerprintSecret(VALUE)).not.toBe(VALUE)
  })

  it("treats a throwing store as empty, so the fallback and the named error stay reachable", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    const broken = { read: async () => { throw new Error("backend unsupported") }, write: async () => {} }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

    vi.stubEnv("AGENTPROTO_APP_SECRETS_ENV_FALLBACK", "0")
    const refused = await call(dir, createStoreAppSecretSource({ store: broken, auditPath }))
    expect((refused as { isError?: boolean }).isError).toBe(true)
    expect(textOf(refused)).toContain(`'${SLUG}' has no stored value`)
    vi.unstubAllEnvs()

    process.env[SLUG] = VALUE
    const allowed = await call(dir, createStoreAppSecretSource({ store: broken, auditPath }))
    expect((allowed as { isError?: boolean }).isError).not.toBe(true)
    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
    warn.mockRestore()
  })

  it("merges caller-supplied secrets over stored values, the caller winning per name", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })

    await performExposedToolCall(
      registryFor(dir),
      { appId: APP_ID, id: TOOL, args: {} },
      { appSecrets: createStoreAppSecretSource({ store, auditPath }), secrets: { [SLUG]: "supplied-value-1" } },
    )

    expect(seenAuth).toEqual(["Bearer supplied-value-1"])
  })

  it("never reads a name the app did not declare in requires.secrets", async () => {
    const dir = await buildApp(root, { declareSecret: false })
    await store.write(appSecretRef(APP_ID, SLUG), { value: VALUE, kind: "pat" })
    const read = vi.fn(async () => VALUE)
    const source: AppSecretSource = { read, audit: vi.fn(), envFallback: () => false }

    const res = await call(dir, source)

    expect(read).not.toHaveBeenCalled()
    expect((res as { isError?: boolean }).isError).toBe(true)
    expect(seenAuth).toEqual([])
  })

  it("audits and warns on an environment read for a name the app did not declare", async () => {
    const dir = await buildApp(root, { declareSecret: false })
    process.env[SLUG] = VALUE
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const read = vi.fn(async () => undefined)
    const source = createStoreAppSecretSource({ store, auditPath })

    await call(dir, { ...source, read })

    expect(read).not.toHaveBeenCalled()
    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
    const lines = (await readFile(auditPath, "utf8")).trim().split("\n").map(l => JSON.parse(l) as AppSecretAuditLine)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ app: APP_ID, slug: SLUG, source: "env", fingerprint: fingerprintSecret(VALUE) })
    expect(warn.mock.calls.some(c => String(c[0]).includes(`'${SLUG}'`))).toBe(true)
    warn.mockRestore()
  })

  it("reads no environment value at all for an undeclared name when the fallback is 0", async () => {
    const dir = await buildApp(root, { declareSecret: false })
    process.env[SLUG] = VALUE
    vi.stubEnv("AGENTPROTO_APP_SECRETS_ENV_FALLBACK", "0")

    const res = await call(dir, createStoreAppSecretSource({ store, auditPath }))
    vi.unstubAllEnvs()

    expect((res as { isError?: boolean }).isError).toBe(true)
    expect(seenAuth).toEqual([])
  })
})

describe("a secret that only the shared slot of the default home holds", () => {
  it("is named in the missing-value note, by existence only", async () => {
    const store = Object.assign(new MemoryStore(), {
      heldOnlyInSharedSlot: async () => true,
    })
    const source = createStoreAppSecretSource({ store })
    expect(await source.read(APP_ID, SLUG)).toBeUndefined()
    const note = (await source.sharedSlotNote?.(APP_ID, SLUG)) ?? ""
    expect(note).toContain("shared key store slot")
    expect(note).toContain(`agentproto app secret set ${APP_ID} ${SLUG}`)
  })

  it("adds nothing when the shared slot holds no such entry", async () => {
    const source = createStoreAppSecretSource({ store: new MemoryStore() })
    expect(await source.sharedSlotNote?.(APP_ID, SLUG)).toBe("")
  })
})
