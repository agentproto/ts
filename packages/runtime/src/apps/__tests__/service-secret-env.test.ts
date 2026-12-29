import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryStore } from "@agentproto/auth"
import { APP_DATA_BINDINGS_ENV, serviceStartEnvironment } from "../data-bindings.js"
import {
  appSecretRef,
  createStoreAppSecretSource,
  fingerprintSecret,
  serviceSecretEnvironment,
} from "../secret-resolution.js"

const APP_ID = "@test/svc-app"
// A made-up placeholder, not a credential.
const STORED = "placeholder-stored-value"

describe("secrets declared by an app reach its service", () => {
  let root: string
  let store: MemoryStore
  let auditPath: string
  let appDir: string

  const source = () => createStoreAppSecretSource({ store, auditPath })

  async function writeApp(secrets: string[]): Promise<void> {
    await mkdir(join(appDir, ".agentproto"), { recursive: true })
    await writeFile(
      join(appDir, ".agentproto", "APP.md"),
      `---\nschema: app/v1\nid: "${APP_ID}"\nrequires:\n  secrets: [${secrets.join(", ")}]\n---\nbody\n`,
      "utf8",
    )
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), ".tmp-service-secret-env-"))
    appDir = join(root, "app")
    auditPath = join(root, "audit.jsonl")
    store = new MemoryStore()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("adds the stored value of each declared name and marks the env as holding credentials", async () => {
    await writeApp(["SVC_KEY_A", "SVC_KEY_B"])
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })

    const out = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })

    expect(out.env).toEqual({ SVC_KEY_A: STORED })
    expect(out.containsCredentials).toBe(true)
  })

  it("reports a name that only the shared slot of the default home holds", async () => {
    await writeApp(["SVC_KEY_A"])
    const held = Object.assign(new MemoryStore(), { heldOnlyInSharedSlot: async () => true })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const out = await serviceSecretEnvironment({
      source: createStoreAppSecretSource({ store: held, auditPath }),
      appId: APP_ID,
      appDir,
      serviceName: "api",
    })
    expect(out.env).toEqual({})
    expect(out.notes?.[0]).toContain("shared key store slot of the default home")
    expect(out.notes?.[0]).toContain(`agentproto app secret set ${APP_ID} SVC_KEY_A`)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("skips a declared name with no stored value, without throwing", async () => {
    await writeApp(["SVC_KEY_A"])
    const out = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
    expect(out).toEqual({ env: {}, containsCredentials: false })
  })

  it("adds nothing for a name the app does not declare", async () => {
    await writeApp([])
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })
    const out = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
    expect(out.env).toEqual({})
  })

  it("audits each resolution with a fingerprint and never writes the value", async () => {
    await writeApp(["SVC_KEY_A", "SVC_KEY_B"])
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })
    await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })

    const raw = await readFile(auditPath, "utf8")
    expect(raw).not.toContain(STORED)
    const lines = raw.trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: "app-secret.resolve",
        app: APP_ID,
        slug: "SVC_KEY_A",
        tool: "service:api",
        source: "store",
        fingerprint: fingerprintSecret(STORED),
      }),
    )
    expect(lines).toContainEqual(expect.objectContaining({ event: "app-secret.missing", slug: "SVC_KEY_B" }))
  })

  it("a declared name found only in the daemon environment is audited as an environment read", async () => {
    await writeApp(["SVC_KEY_ENV"])
    process.env.SVC_KEY_ENV = STORED
    try {
      const out = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
      expect(out.env).toEqual({ SVC_KEY_ENV: STORED })
      const raw = await readFile(auditPath, "utf8")
      expect(raw).not.toContain(STORED)
      expect(JSON.parse(raw.trim())).toMatchObject({ event: "app-secret.resolve", slug: "SVC_KEY_ENV", source: "env" })

      // With the fallback off the environment is neither read nor audited as a hit.
      const off = createStoreAppSecretSource({ store, auditPath, envFallback: () => false })
      const none = await serviceSecretEnvironment({ source: off, appId: APP_ID, appDir, serviceName: "api" })
      expect(none).toEqual({ env: {}, containsCredentials: false })
    } finally {
      delete process.env.SVC_KEY_ENV
    }
  })

  it("never takes a reserved host name, and does not hide a failing store", async () => {
    const callScoped = ["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID", "AGENTPROTO_APP_APPROVAL_ID", "AGENTPROTO_CALLER_APP_ID", "AGENTPROTO_CALLER_APP_PROVED"]
    await writeApp(["AGENTPROTO_PUBLIC_URL", "AGENTPROTO_APP_ID", ...callScoped, "SVC_KEY_A"])
    for (const name of ["AGENTPROTO_PUBLIC_URL", "AGENTPROTO_APP_ID", "SVC_KEY_A"]) await store.write(appSecretRef(APP_ID, name), { value: STORED, kind: "pat" })
    // a value in the store, then (with the store empty) a value in the daemon's environment
    for (const name of callScoped) await store.write(appSecretRef(APP_ID, name), { value: STORED, kind: "pat" })
    const out = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
    expect(out.env).toEqual({ SVC_KEY_A: STORED })

    const emptied = new MemoryStore()
    await emptied.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })
    for (const name of callScoped) vi.stubEnv(name, "invented-in-the-daemons-environment")
    try {
      const fromEnv = await serviceSecretEnvironment({ source: createStoreAppSecretSource({ store: emptied, auditPath, envFallback: () => true }), appId: APP_ID, appDir, serviceName: "api" })
      expect(fromEnv.env).toEqual({ SVC_KEY_A: STORED })
    } finally {
      vi.unstubAllEnvs()
    }

    const failing = { ...source(), audit: async () => { throw new Error("audit sink down") } }
    await expect(serviceSecretEnvironment({ source: failing, appId: APP_ID, appDir, serviceName: "api" })).rejects.toThrow("audit sink down")
  })

  it("never takes from a secret a name the host sets itself", async () => {
    await writeApp(["SVC_HOST_KEY", "SVC_KEY_A"])
    await store.write(appSecretRef(APP_ID, "SVC_HOST_KEY"), { value: STORED, kind: "pat" })
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })
    const out = await serviceStartEnvironment({}, APP_ID, "api", appDir, { SVC_HOST_KEY: "host-value" }, source())
    expect(out.env).toEqual({ SVC_KEY_A: STORED })
  })

  it("the start environment carries the secrets next to the bindings, and a binding wins on a clash", async () => {
    await writeApp(["SVC_KEY_A", APP_DATA_BINDINGS_ENV])
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })
    await store.write(appSecretRef(APP_ID, APP_DATA_BINDINGS_ENV), { value: STORED, kind: "pat" })

    const none = await serviceStartEnvironment({}, APP_ID, "api", appDir, undefined, source())
    expect(none.env).toEqual({ SVC_KEY_A: STORED, [APP_DATA_BINDINGS_ENV]: STORED })
    expect(none.containsCredentials).toBe(true)

    const bound = await serviceStartEnvironment({ files: { kind: "files", path: "/x" } }, APP_ID, "api", appDir, undefined, source())
    expect(bound.env.SVC_KEY_A).toBe(STORED)
    expect(JSON.parse(bound.env[APP_DATA_BINDINGS_ENV]!)).toEqual({ files: { kind: "files", path: "/x" } })
  })
})
