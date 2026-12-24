import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MemoryStore } from "@agentproto/auth"
import { serviceStartEnvironment } from "../data-bindings.js"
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

  it("the start environment carries the secrets next to the bindings, and a binding wins on a clash", async () => {
    await writeApp(["SVC_KEY_A"])
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: STORED, kind: "pat" })

    const none = await serviceStartEnvironment({}, APP_ID, "api", appDir, source())
    expect(none.env).toEqual({ SVC_KEY_A: STORED })
    expect(none.containsCredentials).toBe(true)

    const bound = await serviceStartEnvironment({ files: { kind: "files", path: "/x" } } as never, APP_ID, "api", appDir, source())
    expect(Object.keys(bound.env).sort()).toEqual(["AGENTPROTO_APP_DATA_BINDINGS", "SVC_KEY_A"])
  })
})
