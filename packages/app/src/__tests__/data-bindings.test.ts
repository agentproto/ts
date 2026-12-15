import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { loadAppHandle } from "../load-app.js"
import { packApp, unpackApp } from "../pack.js"
import { validateDataBundle } from "../data-bundle.js"
import { dataDefinitionError } from "../data-definition.js"

describe("declared app data", () => {
  let scratch: string
  let root: string
  const types = [{ name: "entry", version: 1, schema: "entry.json" }]

  beforeEach(async () => {
    scratch = await mkdtemp(join(process.cwd(), ".test-data-bindings-"))
    root = join(scratch, "bundle")
    await mkdir(root)
  })

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true })
  })

  it("accepts legacy manifests and names in separate lists", () => {
    expect(dataDefinitionError({ dir: "store" })).toBeUndefined()
    expect(dataDefinitionError({ types, binds: [{ name: "entry", kind: "files" }] })).toBeUndefined()
  })

  it("rejects duplicate names, invalid versions and incompatible SQL declarations", () => {
    expect(dataDefinitionError({ types: [...types, ...types] })).toMatch(/duplicate/)
    expect(dataDefinitionError({ types: [{ ...types[0], version: 0 }] })).toMatch(/positive/)
    expect(dataDefinitionError({ binds: [{ name: "db", kind: "sqlite", scope: "network", schema: false }] })).toMatch(/scope/)
    expect(dataDefinitionError({ binds: [{ name: "db", kind: "postgres", schema: true }] })).toMatch(/migrations/)
  })

  it("preserves declarations through packaging and manifest loading", async () => {
    await mkdir(join(root, ".agentproto"))
    await mkdir(join(root, "migrations"))
    await writeFile(join(root, "index.html"), "<h1>Ledger</h1>")
    await writeFile(join(root, "migrations", "0001.sql"), "SELECT 1;")
    await writeFile(join(root, "entry.json"), '{"type":"object"}')
    await writeFile(join(root, ".agentproto", "APP.md"), [
      "---", "schema: app/v1", "id: ledger", "version: 1.0.0", "agents: []", "workflows: []", "ui: { path: index.html }", "data:",
      "  types:", "    - { name: entry, version: 1, schema: entry.json }",
      "  binds:", "    - { name: store, kind: sqlite, schema: true, migrations: migrations }",
      "---", "# Ledger",
    ].join("\n"))
    const { file } = await packApp({ appDir: root, out: join(scratch, "ledger.agentapp") })
    const dest = join(scratch, "installed")
    await unpackApp({ file, dest })
    expect((await loadAppHandle(dest)).data).toEqual({
      types,
      binds: [{ name: "store", kind: "sqlite", schema: true, migrations: "migrations" }],
    })
    await rm(join(dest, "migrations"), { recursive: true })
    await expect(loadAppHandle(dest)).rejects.toThrow(/migrations/)
  })

  it("refuses an unknown $schema dialect instead of validating it as draft-07", async () => {
    await writeFile(join(root, "entry.json"), '{"$schema":"https://example.test/unknown","type":"object"}')
    await expect(validateDataBundle(root, { types })).rejects.toThrow(/unsupported \$schema/)
    await writeFile(join(root, "entry.json"), '{"$schema":"http://json-schema.org/draft-07/schema#","type":"object"}')
    await expect(validateDataBundle(root, { types })).resolves.toBeUndefined()
  })

  it("compiles bundle references and rejects absent, invalid and excluded schemas", async () => {
    await expect(validateDataBundle(root, { types })).rejects.toThrow(/Invalid schema/)
    await writeFile(join(root, "entry.json"), '{"$ref":"fields.json"}')
    await writeFile(join(root, "fields.json"), '{"type":"object"}')
    await expect(validateDataBundle(root, { types })).resolves.toBeUndefined()
    await expect(validateDataBundle(root, { types }, new Set(["entry.json"]))).rejects.toThrow(/excluded/)
    await writeFile(join(root, "fields.json"), '{"type":"invalid"}')
    await expect(validateDataBundle(root, { types })).rejects.toThrow(/Invalid schema/)
  })

  it("rejects remote references and bundle symlink escapes", async () => {
    await writeFile(join(root, "entry.json"), '{"$ref":"https://example.test/fields.json"}')
    await expect(validateDataBundle(root, { types })).rejects.toThrow(/within the app bundle/)
    await writeFile(join(scratch, "outside.json"), "{}")
    await symlink(join(scratch, "outside.json"), join(root, "fields.json"))
    await writeFile(join(root, "entry.json"), '{"$ref":"fields.json"}')
    await expect(validateDataBundle(root, { types })).rejects.toThrow(/escapes/)
  })
})
