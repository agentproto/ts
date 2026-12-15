import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  APP_DATA_BINDINGS_ENV,
  resolveAppBindings,
  serviceBindingEnvironment,
} from "../data-bindings.js"

describe("app storage bindings", () => {
  let scratch: string

  beforeEach(async () => {
    scratch = await mkdtemp(join(process.cwd(), ".test-data-bindings-"))
  })

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true })
  })

  it("uses each installation's existing local data", async () => {
    const declarations = [{ name: "journal", kind: "sqlite", schema: false }] as const
    const policy = { bindings: { journal: { kind: "sqlite", path: "journal.sqlite" } } } as const
    for (const appId of ["one", "two"]) {
      const dataDir = join(scratch, appId)
      await mkdir(dataDir)
      const path = join(dataDir, "journal.sqlite")
      await writeFile(path, appId)
      const first = await resolveAppBindings({ appId, dataDir, declarations, policy })
      expect(first.bindings.journal).toEqual({ kind: "sqlite", path })
      await expect(resolveAppBindings({
        appId, dataDir, declarations, policy, previous: first.fingerprints,
      })).resolves.toEqual(first)
    }
  })

  it("never binds the whole data directory", async () => {
    for (const path of ["", "."]) {
      await expect(resolveAppBindings({
        appId: "ledger", dataDir: scratch, declarations: [{ name: "docs", kind: "files" }],
        policy: { bindings: { docs: { kind: "files", path } } },
      })).rejects.toThrow("BIND_INCOMPATIBLE")
    }
  })

  it("refuses missing, incompatible and implicitly replaced placements", async () => {
    const declarations = [{ name: "docs", kind: "files" }] as const
    const input = { appId: "ledger", dataDir: scratch, declarations }
    const policy = { bindings: { docs: { kind: "files", path: "saved" } } } as const
    await expect(resolveAppBindings(input)).rejects.toThrow("BIND_MISSING")
    await expect(resolveAppBindings({ ...input, policy })).rejects.toThrow("BIND_INCOMPATIBLE")
    await mkdir(join(scratch, "saved"))
    await mkdir(join(scratch, "other"))
    await symlink("other", join(scratch, "alias"))
    const first = await resolveAppBindings({ ...input, policy })
    expect((await resolveAppBindings({ ...input, declarations: [], policy, previous: first.fingerprints })).fingerprints).toEqual({})
    await expect(resolveAppBindings({
      ...input,
      policy: { bindings: { docs: { kind: "files", path: "alias" } } },
      previous: first.fingerprints,
    })).rejects.toThrow("uninstall and install the app again")
  })

  it("reads Postgres credentials only for the service environment", async () => {
    const input = {
      appId: "ledger",
      dataDir: scratch,
      declarations: [{ name: "db", kind: "postgres", scope: "network", schema: false }],
      policy: { bindings: { db: { kind: "postgres", secret: "LEDGER_DB" } } },
    } as const
    const { bindings, fingerprints } = await resolveAppBindings(input)
    const dsn = "postgres://demo:example@localhost/ledger"
    const read = vi.fn(async () => dsn)
    const audit = vi.fn()
    const source = { read, audit, envFallback: () => false }
    expect(bindings.db).toEqual({ kind: "postgres", secret: "LEDGER_DB" })
    expect(JSON.stringify(fingerprints)).not.toContain("LEDGER_DB")
    expect(read).not.toHaveBeenCalled()
    const result = await serviceBindingEnvironment(bindings, "ledger", "api", source)
    expect(read).toHaveBeenCalledExactlyOnceWith("ledger", "LEDGER_DB")
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ app: "ledger", slug: "LEDGER_DB", tool: "service:api" }))
    expect(result).toEqual({
      env: { [APP_DATA_BINDINGS_ENV]: JSON.stringify({ db: { kind: "postgres", dsn } }) },
      containsCredentials: true,
    })
  })
})
