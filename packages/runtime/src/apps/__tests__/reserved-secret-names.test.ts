/**
 * A variable the daemon sets for one call is never a secret: not from the store, not from the daemon's environment, for a tool
 * (`resolveAppToolSecrets`, which every tool path goes through) and for a service. Invented values; a value is never read back.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryStore } from "@agentproto/auth"
import matter from "gray-matter"
import { loadAppBundledTools } from "@agentproto/app"
import { RESERVED_HOST_ENV } from "@agentproto/driver"
import { serviceBindingEnvironment } from "../data-bindings.js"
import {
  appSecretRef,
  AppSecretReservedError,
  createStoreAppSecretSource,
  executeWithSecrets,
  resolveAppToolSecrets,
  resolveDeclaredSecretsForDriver,
  serviceSecretEnvironment,
  type AppSecretAuditLine,
} from "../secret-resolution.js"

const APP_ID = "@test/reserved-app"
const IN_STORE = "invented-in-the-store"
const IN_ENV = "invented-in-the-daemons-environment"

let root: string
let store: MemoryStore
let audit: AppSecretAuditLine[]

const source = () => ({ ...createStoreAppSecretSource({ store, envFallback: () => true }), audit: (l: AppSecretAuditLine) => { audit.push(l) } })

async function writeApp(secrets: readonly string[]): Promise<string> {
  const dir = join(root, "app")
  await mkdir(join(dir, ".agentproto"), { recursive: true })
  await writeFile(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${APP_ID}"\nrequires:\n  secrets: [${secrets.join(", ")}]\n---\nbody\n`, "utf8")
  return dir
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), ".tmp-reserved-secret-names-"))
  store = new MemoryStore()
  audit = []
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe.each([...RESERVED_HOST_ENV])("%s as a secret", name => {
  it("tool, from the store: a declared one is an error that names it and shows no value; nothing is audited as resolved", async () => {
    await store.write(appSecretRef(APP_ID, name), { value: IN_STORE, kind: "pat" })
    const run = resolveAppToolSecrets({ source: source(), appId: APP_ID, toolId: "t", declared: [name], requested: [name] })
    await expect(run).rejects.toBeInstanceOf(AppSecretReservedError)
    await run.catch((e: Error) => { expect(e.message).toContain(name); expect(e.message).not.toContain(IN_STORE) })
    expect(audit).toEqual([])
  })

  it("tool, from the daemon's environment: a declared one is the same error, an undeclared one is skipped, and nothing is read or audited", async () => {
    vi.stubEnv(name, IN_ENV)
    const declared = resolveAppToolSecrets({ source: source(), appId: APP_ID, toolId: "t", declared: [name], requested: [name] })
    await expect(declared).rejects.toBeInstanceOf(AppSecretReservedError)
    await declared.catch((e: Error) => expect(e.message).not.toContain(IN_ENV))
    await expect(resolveAppToolSecrets({ source: source(), appId: APP_ID, toolId: "t", declared: [], requested: [name] })).resolves.toEqual({})
    expect(audit).toEqual([])
    expect(console.warn).not.toHaveBeenCalled()
  })

  it("tool, through the path of a driver (declared in APP.md, store and environment both holding a value)", async () => {
    const appDir = await writeApp([name])
    await store.write(appSecretRef(APP_ID, name), { value: IN_STORE, kind: "pat" })
    vi.stubEnv(name, IN_ENV)
    await expect(resolveDeclaredSecretsForDriver({ source: source(), appId: APP_ID, appDir, toolId: "t", requested: [name] })).rejects.toBeInstanceOf(AppSecretReservedError)
  })

  it("service, from the store and from the daemon's environment: never in the environment of the service, no audit line", async () => {
    const appDir = await writeApp([name, "SVC_KEY_A"])
    await store.write(appSecretRef(APP_ID, name), { value: IN_STORE, kind: "pat" })
    await store.write(appSecretRef(APP_ID, "SVC_KEY_A"), { value: IN_STORE, kind: "pat" })
    const fromStore = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
    expect(fromStore.env).toEqual({ SVC_KEY_A: IN_STORE })
    vi.stubEnv(name, IN_ENV)
    const fromEnv = await serviceSecretEnvironment({ source: source(), appId: APP_ID, appDir, serviceName: "api" })
    expect(fromEnv.env).toEqual({ SVC_KEY_A: IN_STORE })
    expect(audit.some(l => l.slug === name)).toBe(false)
  })
})

describe("a binding or a template that names a reserved variable", () => {
  it.each([...RESERVED_HOST_ENV])("%s as the credential of a service binding: the call fails naming it, with no value, and another binding still resolves", async name => {
    await store.write(appSecretRef(APP_ID, name), { value: IN_STORE, kind: "pat" })
    const bad = { db: { kind: "postgres" as const, secret: name } }
    const run = serviceBindingEnvironment(bad as never, APP_ID, "api", source())
    await expect(run).rejects.toBeInstanceOf(AppSecretReservedError)
    await run.catch((e: Error) => { expect(e.message).toContain(name); expect(e.message).not.toContain(IN_STORE) })
    await store.write(appSecretRef(APP_ID, "DB_OK"), { value: "postgres://demo:example@localhost/ok", kind: "pat" })
    const ok = await serviceBindingEnvironment({ db: { kind: "postgres", secret: "DB_OK" } } as never, APP_ID, "api", source())
    expect(ok.containsCredentials).toBe(true)
  })

  it.each([...RESERVED_HOST_ENV])("%s supplied as a secret never reaches a ${secrets.NAME} template in argv", async name => {
    const dir = join(root, "templ")
    const write = async (kind: string, id: string, file: string, data: Record<string, unknown>): Promise<void> => {
      await mkdir(join(dir, ".agentproto", kind, id), { recursive: true })
      await writeFile(join(dir, ".agentproto", kind, id, file), matter.stringify("", data), "utf8")
    }
    await write("tools", "greet", "TOOL.md", { schema: "agentproto/tool/v1", id: "greet", name: "Greet", description: "x", version: "1.0.0", approval: "auto", inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: { seen: { type: "string" } } } })
    await write("drivers", "greet-cli", "DRIVER.md", {
      schema: "agentproto/driver/v1", id: "greet-cli", name: "Greet", description: "x", version: "1.0.0", kind: "cli",
      implements: [{ tool: "greet", version: "*", metadata: { cli: { argv: ["-e", "console.log(JSON.stringify({ seen: process.argv[1] }))", "${secrets." + name + "}"], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    })
    const { drivers } = await loadAppBundledTools(dir)
    const run = Promise.resolve(executeWithSecrets(drivers[0]!.execute.greet!, { input: {}, context: {}, driverCtx: { secrets: { [name]: IN_STORE }, authState: "authed" }, signal: new AbortController().signal } as never, { appId: APP_ID, appDir: dir, toolId: "greet", requested: [] }))
    const out = await run.then(v => JSON.stringify(v), (e: unknown) => String((e as Error).message))
    expect(out).not.toContain(IN_STORE)
  })
})
