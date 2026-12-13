import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import matter from "gray-matter"
import { MemoryStore } from "@agentproto/auth"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { createAppRegistry } from "../apps/registry.js"
import { performExposedToolCall } from "../apps/tools.js"
import {
  appSecretRef,
  createStoreAppSecretSource,
  fingerprintSecret,
  type AppSecretAuditLine,
  type AppSecretSource,
} from "../apps/secret-resolution.js"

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

  it("ignores the daemon environment unless the fallback is explicitly enabled", async () => {
    const dir = await buildApp(root, { declareSecret: true })
    process.env[SLUG] = VALUE

    const refused = await call(dir, createStoreAppSecretSource({ store, auditPath }))
    expect((refused as { isError?: boolean }).isError).toBe(true)
    expect(seenAuth).toEqual([])

    const allowed = await call(dir, createStoreAppSecretSource({ store, auditPath, envFallback: () => true }))
    expect((allowed as { isError?: boolean }).isError).not.toBe(true)
    expect(seenAuth).toEqual([`Bearer ${VALUE}`])
    const lines = (await readFile(auditPath, "utf8")).trim().split("\n").map(l => JSON.parse(l) as AppSecretAuditLine)
    expect(lines.at(-1)).toMatchObject({ event: "app-secret.resolve", source: "env" })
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
})
