import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { loadModule } from "../load-module.js"
import { openSqlite } from "../sqlite.js"

const hasName = (m: unknown): m is { name: string } =>
  typeof m === "object" && m !== null && typeof (m as { name?: unknown }).name === "string"

describe("loadModule", () => {
  const dir = mkdtempSync(join(tmpdir(), "load-module-"))
  const file = join(dir, "mod.mjs")
  writeFileSync(file, 'export const name = "ok"\n')
  const spec = pathToFileURL(file).href

  it("returns the namespace when the guard accepts it", async () => {
    const mod = await loadModule(spec, hasName)
    expect(mod.name).toBe("ok")
  })

  it("throws when the guard rejects the namespace", async () => {
    await expect(loadModule(spec, (m): m is { missing: true } => (m as { missing?: boolean }).missing === true)).rejects.toThrow(
      /expected shape/,
    )
  })

  it("rejects when the module does not exist", async () => {
    await expect(loadModule(pathToFileURL(join(dir, "nope.mjs")).href, hasName)).rejects.toThrow()
  })
})

describe("openSqlite", () => {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number)
  const supported = major > 22 || (major === 22 && minor >= 5)
  it.skipIf(!supported)("opens a database and honours readOnly", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "open-sqlite-")), "t.db")
    const rw = await openSqlite(path)
    rw.prepare("create table t (a integer)").run()
    rw.prepare("insert into t values (?)").run(7)
    rw.close()
    const ro = await openSqlite(path, { readOnly: true })
    expect(ro.prepare("select a from t").get()).toEqual({ a: 7 })
    expect(() => ro.prepare("insert into t values (1)").run()).toThrow()
    ro.close()
  })
})
