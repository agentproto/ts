// The dispatcher's tools take their arguments from a model that reads PR content:
// nothing outside the repository's own files is read or written, and no argument
// reaches a shell. Run on a real repository; `ROOT` is taken from the cwd.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Nothing from the caller's environment (a CI job's variables, its tokens) reaches the tools under test.
for (const key of Object.keys(process.env)) {
  if (!["PATH", "HOME", "TMPDIR", "NODE_TEST_CONTEXT"].includes(key)) delete process.env[key]
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-paths-")))
const repo = join(dir, "repo")
const outside = join(dir, "outside")
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" })
const write = (path, text) => {
  mkdirSync(join(repo, path, ".."), { recursive: true })
  writeFileSync(join(repo, path), text)
}

mkdirSync(outside)
writeFileSync(join(outside, "secret"), "secret")
mkdirSync(repo)
git("init", "--quiet", "-b", "main")
write(".gitignore", "dist/\nnode_modules/\n*.log\n")
write("scripts/a.mjs", "a")
write("packages/p/src/x.ts", "needle")
symlinkSync(outside, join(repo, "packages/out"))
symlinkSync(join(outside, "secret"), join(repo, "link.md"))
symlinkSync(join(outside, "new"), join(repo, "dangling.md"))
symlinkSync(join(repo, ".git"), join(repo, "gitdir"))
git("add", "-A")
git("commit", "--quiet", "-m", "base")
// A file name a PR can choose.
write(".changeset/$(touch pwned-name).md", "---\n---\n")

const previous = process.cwd()
process.chdir(repo)
const { buildToolset } = await import("./lib/tools.mjs")
const tools = buildToolset(
  ["write_file", "edit_file", "read_file", "list_dir", "grep_repo", "git_diff", "git_log", "run_command", "write_changeset"],
  { baseRef: "main" },
).impls
test.after(() => {
  process.chdir(previous)
  rmSync(dir, { recursive: true, force: true })
})

const ESCAPES = [
  "../outside/x",
  join(outside, "x"),
  ".git/hooks/pre-commit",
  ".git/config",
  ".GIT/config",
  "gitdir/config",
  "packages/out/x",
  "link.md",
  "dangling.md",
  "node_modules/m/index.js",
  "packages/p/dist/index.mjs",
  "build.log",
]

test("writes stay on the repository's own files", () => {
  for (const path of ESCAPES) {
    assert.match(tools.write_file({ path, content: "x", allowShrink: true }), /^\(refused/, path)
    assert.match(tools.edit_file({ path, old_string: "secret", new_string: "x" }), /^\(refused/, path)
  }
  assert.equal(readFileSync(join(outside, "secret"), "utf8"), "secret")
  assert.equal(existsSync(join(outside, "x")), false)
  assert.equal(existsSync(join(outside, "new")), false)
  assert.equal(existsSync(join(repo, ".git/hooks/pre-commit")), false)
  assert.equal(tools.write_file({ path: "packages/p/src/y.ts", content: "y" }), "Written: packages/p/src/y.ts")
  assert.equal(tools.write_file({ path: "scripts/b.mjs", content: "b" }), "Written: scripts/b.mjs", "a script of the repository is writable")
})

test("a path that cannot be resolved is refused in text, never thrown", () => {
  for (const path of ["scripts/a.mjs/x", "a\0b", "x".repeat(5000), "loop/x", 42]) {
    if (path === "loop/x") symlinkSync("loop", join(repo, "loop"))
    assert.match(tools.write_file({ path, content: "x" }), /^\(refused/, String(path).slice(0, 20))
    assert.match(tools.edit_file({ path, old_string: "a", new_string: "b" }), /^\(refused/)
    if (path !== "x".repeat(5000)) assert.match(tools.read_file({ path }), /^\(/)
  }
})

test("pinned paths are not written, and the refusal is logged for the thread", t => {
  process.env.AGENTFLOW_PINNED_PATHS = ".github scripts AGENTS.md"
  process.env.AGENTFLOW_REFUSED_LOG = join(dir, "refused")
  t.after(() => {
    delete process.env.AGENTFLOW_PINNED_PATHS
    delete process.env.AGENTFLOW_REFUSED_LOG
  })
  for (const path of [".github/workflows/x.yml", "scripts/a.mjs", "Scripts/a.mjs", "AGENTS.md", "./src/../scripts/c.mjs"]) {
    assert.match(tools.write_file({ path, content: "x" }), /made by hand/, path)
  }
  assert.equal(readFileSync(join(repo, "scripts/a.mjs"), "utf8"), "a")
  assert.deepEqual(readFileSync(join(dir, "refused"), "utf8").trim().split("\n"), [
    ".github/workflows/x.yml", "scripts/a.mjs", "Scripts/a.mjs", "AGENTS.md", "scripts/c.mjs",
  ])
})

test("a refusal log that cannot be written does not change the refusal", t => {
  process.env.AGENTFLOW_PINNED_PATHS = "scripts"
  process.env.AGENTFLOW_REFUSED_LOG = join(dir, "no-such-dir", "log")
  t.after(() => {
    delete process.env.AGENTFLOW_PINNED_PATHS
    delete process.env.AGENTFLOW_REFUSED_LOG
  })
  assert.match(tools.write_file({ path: "scripts/a.mjs", content: "x" }), /made by hand/)
})

test("reads stay in the repository", () => {
  for (const path of ["../outside/secret", join(outside, "secret"), "link.md", "packages/out/secret", ".git/config", "gitdir/config"]) {
    assert.match(tools.read_file({ path }), /^\(refused/, path)
  }
  assert.match(tools.list_dir({ path: ".." }), /^\(refused/)
  assert.equal(tools.read_file({ path: "scripts/a.mjs" }), "a")
  assert.match(tools.grep_repo({ pattern: "needle" }), /packages\/p\/src\/x\.ts:1:needle/)
  assert.equal(tools.grep_repo({ pattern: "secret" }), "(no matches)")
})

test("no tool argument or file name reaches a shell", () => {
  tools.grep_repo({ pattern: "$(touch pwned-grep)" })
  tools.git_log({ from: "$(touch pwned-log)" })
  tools.git_diff({ from: "$(touch pwned-diff)" })
  assert.equal(tools.git_diff({ from: "--output=pwned-option" }), "(invalid ref)")
  tools.run_command({ command: "pnpm lint ; touch pwned-run" })
  tools.run_command({ command: "pnpm lint $(touch pwned-sub)" })
  tools.write_changeset({ packages: [{ name: "@agentproto/p", bump: "patch" }], summary: "s" })
  assert.deepEqual(execFileSync("find", [dir, "-name", "pwned*"], { encoding: "utf8" }), "")
})
