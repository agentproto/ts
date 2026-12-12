import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { buildGraph, compare, measure, toBaseline } from "./check-runtime-cycles.mjs"
import { moduleRefs } from "./lib/ts-module-refs.mjs"

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-cycles-"))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  return root
}

const valueOf = (text, file = "/x/a.ts") => moduleRefs(file, text).map(r => [r.specifier, r.kind, r.value])

test("an import whose names are only used as types is not a value edge", () => {
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nlet x: A`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\ntype T = typeof A`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nclass C implements A {}`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\ninterface I extends A {}`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import type { A } from "./b.js"\nA`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { type A } from "./b.js"\nA`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nconst o = { A: 1 }; o.A`), [["./b.js", "import", false]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"`), [["./b.js", "import", false]])
})

test("value uses, side-effect imports and value re-exports are value edges", () => {
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nA()`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nclass C extends A {}`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nconst o = { A }`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`import { A } from "./b.js"\nexport { A }`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`import * as ns from "./b.js"\nns.f()`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`import "./b.js"`), [["./b.js", "import", true]])
  assert.deepEqual(valueOf(`export * from "./b.js"`), [["./b.js", "export", true]])
  assert.deepEqual(valueOf(`export { f } from "./b.js"`), [["./b.js", "export", true]])
  assert.deepEqual(valueOf(`export type { T } from "./b.js"`), [["./b.js", "export", false]])
  assert.deepEqual(valueOf(`export { type T } from "./b.js"`), [["./b.js", "export", false]])
  assert.deepEqual(valueOf(`const m = await import("./b.js")`), [["./b.js", "dynamic", undefined]])
})

test("a cycle that only exists through type imports is not a value cycle", () => {
  const root = fixture({
    "a.ts": `import { B } from "./b.js"\nexport const a = (b: B) => b\n`,
    "b.ts": `import { a } from "./a.js"\nexport type B = number\nexport const b = a\n`,
  })
  const m = measure(root)
  assert.equal(m.largestValueComponent, 0)
  assert.equal(m.largestComponentCountingTypes, 2)
})

test("value cycles are found, tests and fixtures are left out", () => {
  const root = fixture({
    "a.ts": `import { b } from "./b.js"\nexport const a = () => b()\n`,
    "b.ts": `import { c } from "./dir/index.js"\nexport const b = () => c()\n`,
    "dir/index.ts": `import { a } from "../a.js"\nexport const c = () => a()\n`,
    "lazy.ts": `export const l = () => import("./a.js")\n`,
    "__tests__/a.test.ts": `import { a } from "../a.js"\nimport { t } from "./t.js"\na(); t()\n`,
    "__tests__/t.ts": `import "./a.test.js"\nexport const t = 1\n`,
  })
  const { files } = buildGraph(root)
  assert.deepEqual(files, ["a.ts", "b.ts", "dir/index.ts", "lazy.ts"])
  const m = measure(root)
  assert.deepEqual(m.valueComponents, [["a.ts", "b.ts", "dir/index.ts"]])
  assert.deepEqual(m.valueCycleEdges, ["a.ts -> b.ts", "b.ts -> dir/index.ts", "dir/index.ts -> a.ts"])
  assert.equal(m.edges.dynamic, 1)
})

const two = {
  "a.ts": `import { b } from "./b.js"\nexport const a = () => b()\n`,
  "b.ts": `import { a } from "./a.js"\nexport const b = () => a()\n`,
  "c.ts": `export const c = 1\n`,
}

test("the baseline passes as is, and fails on a new cycle", () => {
  const baseline = toBaseline(measure(fixture(two)))
  assert.equal(compare(measure(fixture(two)), baseline).ok, true)
  // A new two-file cycle elsewhere.
  const more = {
    ...two,
    "c.ts": `import { d } from "./d.js"\nexport const c = () => d()\n`,
    "d.ts": `import { c } from "./c.js"\nexport const d = () => c()\n`,
  }
  const r = compare(measure(fixture(more)), baseline)
  assert.equal(r.ok, false)
  assert.match(r.errors.join("\n"), /c\.ts -> d\.ts/)
})

test("fails when the largest component grows", () => {
  const baseline = toBaseline(measure(fixture(two)))
  const grown = {
    ...two,
    "b.ts": `import { a } from "./a.js"\nimport { c } from "./c.js"\nexport const b = () => a() + c()\n`,
    "c.ts": `import { a } from "./a.js"\nexport const c = () => a()\n`,
  }
  const r = compare(measure(fixture(grown)), baseline)
  assert.equal(r.ok, false)
  assert.match(r.errors.join("\n"), /grew from 2 to 3 files/)
})

test("fails on a new edge inside an existing component (a new cycle through the same files)", () => {
  const three = {
    "a.ts": `import { b } from "./b.js"\nexport const a = () => b()\n`,
    "b.ts": `import { c } from "./c.js"\nexport const b = () => c()\n`,
    "c.ts": `import { a } from "./a.js"\nexport const c = () => a()\n`,
  }
  const baseline = toBaseline(measure(fixture(three)))
  const extra = { ...three, "c.ts": `import { a } from "./a.js"\nimport { b } from "./b.js"\nexport const c = () => a() + b()\n` }
  const r = compare(measure(fixture(extra)), baseline)
  assert.equal(r.ok, false)
  assert.match(r.errors.join("\n"), /c\.ts -> b\.ts/)
})

test("a shrinking graph passes with a note asking to lower the baseline", () => {
  const baseline = toBaseline(measure(fixture(two)))
  const r = compare(measure(fixture({ ...two, "b.ts": `export const b = () => 1\n` })), baseline)
  assert.equal(r.ok, true)
  assert.match(r.notes.join("\n"), /--update/)
})

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-runtime-cycles.mjs")
const runCli = args => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" })

test("--update refuses a weaker baseline unless --force", () => {
  const baseline = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "runtime-cycles-bl-")), "b.json")
  const clean = fixture({ "a.ts": `export const a = 1\n` })
  assert.equal(runCli(["--root", clean, "--baseline", baseline, "--update"]).status, 0)
  const cyclic = fixture(two)
  const refused = runCli(["--root", cyclic, "--baseline", baseline, "--update"])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /refusing to write a weaker baseline/)
  assert.equal(JSON.parse(fs.readFileSync(baseline, "utf8")).largestValueComponent, 0)
  assert.equal(runCli(["--root", cyclic, "--baseline", baseline, "--update", "--force"]).status, 0)
  assert.equal(JSON.parse(fs.readFileSync(baseline, "utf8")).largestValueComponent, 2)
})

test("a flag without its value is a clear error", () => {
  const r = runCli(["--root"])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--root needs a value/)
})
