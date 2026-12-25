import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..")
const READER = ["packages", "doctype", "src", "front-matter.ts"].join("/")
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/
const TEST_FILE = /\.test\.[cm]?[jt]sx?$|(?:^|\/)__tests__\//
const SKIP_DIRS = new Set(["node_modules", "dist", ".turbo", ".git", "coverage"])
const IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']gray-matter["']/

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) yield* walk(full)
    else if (SOURCE.test(name)) yield full
  }
}

describe("front matter reader", () => {
  it("is the only source file that imports gray-matter", () => {
    const offenders: string[] = []
    for (const top of ["packages", "adapters", "scripts"]) {
      for (const file of walk(join(root, top))) {
        const rel = relative(root, file).split(sep).join("/")
        if (rel === READER || TEST_FILE.test(rel)) continue
        if (rel.endsWith("tsup.config.ts")) continue
        if (IMPORT.test(readFileSync(file, "utf8"))) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })
})
