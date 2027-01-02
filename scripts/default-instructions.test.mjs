// Instruction files in subfolders come from a reference branch: run on a real repository.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

test("instruction files in subfolders come from the default branch and stay out of commits", t => {
  const repo = mkdtempSync(join(tmpdir(), "nested-instructions-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim()
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const text = path => readFileSync(join(repo, path), "utf8")
  git("init", "--quiet", "-b", "main")
  write("AGENTS.md", "root")
  write("pkg/AGENTS.md", "default")
  write("pkg/x.ts", "x")
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  git("checkout", "--quiet", "-b", "feature")
  write("AGENTS.md", "root of the PR")
  write("pkg/AGENTS.md", "head")
  for (const path of ["pkg/sub dir/CLAUDE.md", "pkg/CLAUDE.local.md", "a/.claude/rules/r.md"]) write(path, "head")
  write("other/rules/r.md", "head")
  symlinkSync("../other", join(repo, "pkg/.claude"))
  git("add", "-A")
  git("commit", "--quiet", "-m", "pr")
  const head = git("rev-parse", "HEAD")

  const script = new URL("default-instructions.sh", import.meta.url).pathname
  const run = () => execFileSync("bash", [script, "main"], { cwd: repo })
  const report = (actions = "") => execFileSync("bash", [script, "--report"], { cwd: repo, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: actions } })
  assert.equal(report(), "", "nothing was set aside yet")
  run()
  run()
  assert.equal(text("pkg/AGENTS.md"), "default")
  for (const path of ["pkg/sub dir/CLAUDE.md", "pkg/CLAUDE.local.md", "a/.claude/rules/r.md"]) assert.equal(existsSync(join(repo, path)), false, path)
  assert.equal(existsSync(join(repo, "pkg/.claude/rules/r.md")), false, "a link in place of the folder")
  assert.equal(text("AGENTS.md"), "root of the PR", "the root is REVIEW_CONFIG_PATHS'")

  // A job can go to the default branch and come back.
  const release = "git ls-files -v | sed -n 's/^S //p' | git update-index --no-skip-worktree --stdin"
  execFileSync("bash", ["-c", release], { cwd: repo })
  git("checkout", "--quiet", "--", ".")
  git("checkout", "--quiet", "--detach", "main")
  git("checkout", "--quiet", "--no-overwrite-ignore", "feature")
  run()
  assert.equal(text("pkg/AGENTS.md"), "default")

  write("pkg/x.ts", "fixed")
  assert.equal(report(), "", "the default branch's own files are not edits")
  write("pkg/AGENTS.md", "edited")
  write("pkg/sub dir/CLAUDE.md", "recreated")
  assert.deepEqual(report().trim().split("\n").sort(), ["pkg/AGENTS.md", "pkg/sub dir/CLAUDE.md"].map(p => `NOT DELIVERED (instruction file in a subfolder): ${p}`))
  git("add", "-A", "--", ".", ":(exclude)AGENTS.md")
  git("commit", "--quiet", "-m", "fix")
  assert.equal(git("show", "--name-only", "--format=", "HEAD"), "pkg/x.ts")
  assert.equal(git("show", "HEAD:pkg/AGENTS.md"), git("show", `${head}:pkg/AGENTS.md`))

  // New files, before and after they were staged, never reach a commit.
  const added = ["new dir/AGENTS.md", "pkg/new/.claude/rules/[n].md"]
  for (const staged of [false, true]) {
    for (const path of added) write(path, "new")
    write("pkg/x.ts", `again ${staged}`)
    if (staged) git("add", "-A", "--", ".", ":(exclude)AGENTS.md")
    const said = report(staged ? "true" : "")
    for (const path of added) {
      assert.ok(said.includes(`${staged ? "::warning::" : ""}NOT DELIVERED (instruction file in a subfolder): ${path}`), said)
      assert.equal(existsSync(join(repo, path)), false, path)
    }
    git("add", "-A", "--", ".", ":(exclude)AGENTS.md")
    git("commit", "--quiet", "-m", `fix ${staged}`)
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "pkg/x.ts")
  }

  // Staged, then the script runs again: the file carries skip-worktree when --report drops it.
  write("again/AGENTS.md", "new")
  write("pkg/x.ts", "after a second pass")
  git("add", "-A", "--", ".", ":(exclude)AGENTS.md")
  run()
  report()
  git("commit", "--quiet", "-m", "after a second pass")
  assert.equal(git("show", "--name-only", "--format=", "HEAD"), "pkg/x.ts")
})
