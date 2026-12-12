import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { expandSpec, respec, runMove, trackedFiles } from "./runtime-move.mjs"

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime-move.mjs")
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const FILES = {
  "packages/pkg/src/index.ts": `export { run } from "./sandbox-exec.js"\nexport * from "./prov"\n`,
  "packages/pkg/src/sandbox-exec.ts":
    `import { helper } from "./util.js"\nimport type { P } from "./prov/types.js"\nimport { gc } from "./sandbox-gc"\n` +
    `const schema = new URL("./schema.json", import.meta.url)\nexport const run = (p: P) => helper(gc(), schema)\n`,
  "packages/pkg/src/sandbox-gc.ts": `export const gc = () => 1\n`,
  "packages/pkg/src/util.ts": `export const helper = (..._a: unknown[]) => 0\n`,
  "packages/pkg/src/schema.json": `{}\n`,
  "packages/pkg/src/prov/index.ts": `export * from "./types.js"\n`,
  "packages/pkg/src/prov/types.ts": `export type P = number\n`,
  "packages/pkg/src/__tests__/exec.test.ts":
    `import { vi } from "vitest"\nvi.mock("../sandbox-gc.js", () => ({ gc: () => 2 }))\n` +
    `vi.mock("../util.ts")\nconst { run } = await import("../sandbox-exec.js")\n` +
    `type T = typeof import("../prov/index.js")\nimport { P } from "../prov/"\n`,
  "packages/pkg/tsup.config.ts": `export default { entry: { "sandbox-exec": "src/sandbox-exec.ts", index: "src/index.ts" } }\n`,
  "packages/pkg/package.json": `{ "name": "pkg" }\n`,
  "packages/other/src/deep.ts": `import { run } from "../../pkg/src/sandbox-exec.js"\nexport { run }\n`,
  "scripts/list.mjs": `export const paths = ["packages/pkg/src/sandbox-gc.ts", "packages/pkg/src/prov/types.ts", "packages/pkg/src/prov"]\n`,
  "scripts/private-names.json": `{ "allow": ["packages/pkg/src/sandbox-exec.ts"] }\n`,
  "docs/guide.md": `See packages/pkg/src/sandbox-gc.ts.\n`,
  "packages/pkg/CHANGELOG.md": `- packages/pkg/src/sandbox-gc.ts\n`,
}

const SPEC = {
  package: "packages/pkg",
  moves: [
    { glob: "sandbox-*.ts", to: "sandbox/", stripPrefix: "sandbox-" },
    { from: "prov/", to: "sandbox/providers/" },
  ],
}

function repo(files = FILES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-move-"))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  git(dir, "init", "-q", "-b", "main")
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A")
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init")
  return dir
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8")

test("respec keeps the style of the specifier", () => {
  const f = "/r/src/a.ts"
  const fNew = "/r/src/sub/a.ts"
  assert.equal(respec("./b.js", f, "/r/src/b.ts", f, "/r/src/x/b.ts"), "./x/b.js")
  assert.equal(respec("./b", f, "/r/src/b.ts", f, "/r/src/x/b.ts"), "./x/b")
  assert.equal(respec("./b.ts", f, "/r/src/b.ts", f, "/r/src/x/b.ts"), "./x/b.ts")
  assert.equal(respec("./d", f, "/r/src/d/index.ts", f, "/r/src/x/d/index.ts"), "./x/d")
  assert.equal(respec("./d/", f, "/r/src/d/index.ts", f, "/r/src/x/d/index.ts"), "./x/d/")
  assert.equal(respec("./b.js", f, "/r/src/b.ts", fNew, "/r/src/b.ts"), "../b.js")
  assert.equal(respec("../src/./b.js", "/r/scripts/s.mjs", "/r/src/b.ts", "/r/scripts/s.mjs", "/r/src/x/b.ts"), "../src/x/b.js")
})

test("expandSpec: globs, folders, prefix stripping, and refusals", () => {
  const dir = repo()
  const moves = expandSpec(SPEC, trackedFiles(dir))
  assert.deepEqual(moves, [
    { from: "packages/pkg/src/sandbox-exec.ts", to: "packages/pkg/src/sandbox/exec.ts" },
    { from: "packages/pkg/src/sandbox-gc.ts", to: "packages/pkg/src/sandbox/gc.ts" },
    { from: "packages/pkg/src/prov/index.ts", to: "packages/pkg/src/sandbox/providers/index.ts" },
    { from: "packages/pkg/src/prov/types.ts", to: "packages/pkg/src/sandbox/providers/types.ts" },
  ])
  const t = trackedFiles(dir)
  assert.throws(() => expandSpec({ package: "packages/pkg", moves: [{ from: "util.ts", to: "auth/util.ts" }] }, t), /auth/)
  assert.throws(() => expandSpec({ package: "packages/pkg", moves: [{ from: "util.ts", to: "index.ts" }] }, t), /already exists/)
  assert.throws(() => expandSpec({ package: "packages/pkg", moves: [{ glob: "nope-*.ts", to: "x/" }] }, t), /matches no/)
})

test("moves with git mv and rewrites every reference, keys of tsup entries kept", () => {
  const dir = repo()
  const r = runMove(dir, expandSpec(SPEC, trackedFiles(dir)), { log: () => {} })
  assert.equal(r.moved, 4)
  assert.deepEqual(r.broken, [])
  assert.equal(r.mocksCheckedBefore, 2)
  assert.equal(r.mocksCheckedAfter, 2)
  // gc.ts and both provider files have no relative import that changes.
  assert.equal(r.pureRenames, 3)

  assert.equal(read(dir, "packages/pkg/src/index.ts"), `export { run } from "./sandbox/exec.js"\nexport * from "./sandbox/providers"\n`)
  assert.equal(
    read(dir, "packages/pkg/src/sandbox/exec.ts"),
    `import { helper } from "../util.js"\nimport type { P } from "./providers/types.js"\nimport { gc } from "./gc"\n` +
      `const schema = new URL("../schema.json", import.meta.url)\nexport const run = (p: P) => helper(gc(), schema)\n`,
  )
  assert.equal(
    read(dir, "packages/pkg/src/__tests__/exec.test.ts"),
    `import { vi } from "vitest"\nvi.mock("../sandbox/gc.js", () => ({ gc: () => 2 }))\n` +
      `vi.mock("../util.ts")\nconst { run } = await import("../sandbox/exec.js")\n` +
      `type T = typeof import("../sandbox/providers/index.js")\nimport { P } from "../sandbox/providers/"\n`,
  )
  assert.equal(
    read(dir, "packages/pkg/tsup.config.ts"),
    `export default { entry: { "sandbox-exec": "src/sandbox/exec.ts", index: "src/index.ts" } }\n`,
  )
  assert.equal(read(dir, "packages/other/src/deep.ts"), `import { run } from "../../pkg/src/sandbox/exec.js"\nexport { run }\n`)
  assert.equal(
    read(dir, "scripts/list.mjs"),
    `export const paths = ["packages/pkg/src/sandbox/gc.ts", "packages/pkg/src/sandbox/providers/types.ts", "packages/pkg/src/sandbox/providers"]\n`,
  )
  assert.match(read(dir, "scripts/private-names.json"), /packages\/pkg\/src\/sandbox\/exec\.ts/)
  // Docs only with --docs; a CHANGELOG is history and never rewritten.
  assert.equal(read(dir, "docs/guide.md"), FILES["docs/guide.md"])
  assert.equal(read(dir, "packages/pkg/CHANGELOG.md"), FILES["packages/pkg/CHANGELOG.md"])

  const status = git(dir, "status", "--porcelain")
  assert.match(status, /^R {2}packages\/pkg\/src\/sandbox-gc\.ts -> packages\/pkg\/src\/sandbox\/gc\.ts$/m)
  assert.ok(!fs.existsSync(path.join(dir, "packages/pkg/src/sandbox-gc.ts")), "no shim at the old path")
})

test("--docs rewrites Markdown mentions too", () => {
  const dir = repo()
  runMove(dir, expandSpec(SPEC, trackedFiles(dir)), { docs: true, log: () => {} })
  assert.equal(read(dir, "docs/guide.md"), `See packages/pkg/src/sandbox/gc.ts.\n`)
  assert.equal(read(dir, "packages/pkg/CHANGELOG.md"), FILES["packages/pkg/CHANGELOG.md"])
})

test("dry run writes nothing", () => {
  const dir = repo()
  const r = runMove(dir, expandSpec(SPEC, trackedFiles(dir)), { dryRun: true, log: () => {} })
  assert.equal(r.dryRun, true)
  assert.equal(r.moved, 4)
  assert.equal(git(dir, "status", "--porcelain"), "")
})

test("refuses to start when a vi.mock path does not resolve before the move", () => {
  const dir = repo({
    ...FILES,
    "packages/pkg/src/__tests__/stale.test.ts": `import { vi } from "vitest"\nvi.mock("../gone.js")\n`,
  })
  assert.throws(() => runMove(dir, expandSpec(SPEC, trackedFiles(dir)), { log: () => {} }), /vi\.mock\("\.\.\/gone\.js"\)/)
  assert.equal(git(dir, "status", "--porcelain"), "")
})

test("regenerates the move from a ref on a fresh branch and commits it", () => {
  const dir = repo()
  const specFile = path.join(dir, "..", `${path.basename(dir)}-spec.json`)
  fs.writeFileSync(specFile, JSON.stringify(SPEC))
  // A file added on main after the spec was written is picked up by the glob.
  fs.writeFileSync(path.join(dir, "packages/pkg/src/sandbox-new.ts"), `export const n = 1\n`)
  git(dir, "add", "-A")
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "more")
  const out = execFileSync(
    process.execPath,
    [SCRIPT, "--spec", specFile, "--from", "main", "--branch", "move-sandbox", "--commit", "move sandbox"],
    { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } },
  )
  assert.match(out, /moved 5 file\(s\)/)
  assert.equal(git(dir, "branch", "--show-current").trim(), "move-sandbox")
  assert.equal(git(dir, "status", "--porcelain"), "")
  assert.ok(fs.existsSync(path.join(dir, "packages/pkg/src/sandbox/new.ts")))
  assert.match(git(dir, "log", "-1", "--format=%s"), /move sandbox/)
})

test("regeneration refuses a dirty tree", () => {
  const dir = repo()
  fs.writeFileSync(path.join(dir, "packages/pkg/src/util.ts"), "// dirty\n")
  const specFile = path.join(dir, "..", `${path.basename(dir)}-spec.json`)
  fs.writeFileSync(specFile, JSON.stringify(SPEC))
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, "--spec", specFile, "--from", "main", "--branch", "x"], { cwd: dir, stdio: "pipe" }),
    /not clean/,
  )
})

test("regeneration resets an existing branch only with --force", () => {
  const dir = repo()
  git(dir, "branch", "move-sandbox")
  const specFile = path.join(dir, "..", `${path.basename(dir)}-spec.json`)
  fs.writeFileSync(specFile, JSON.stringify(SPEC))
  const args = [SCRIPT, "--spec", specFile, "--from", "main", "--branch", "move-sandbox"]
  assert.throws(() => execFileSync(process.execPath, args, { cwd: dir, stdio: "pipe" }), /exists; pass --force/)
  assert.equal(git(dir, "branch", "--show-current").trim(), "main")
  execFileSync(process.execPath, [...args, "--force"], { cwd: dir, stdio: "pipe" })
  assert.equal(git(dir, "branch", "--show-current").trim(), "move-sandbox")
})
