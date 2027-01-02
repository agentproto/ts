import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Nothing from the caller's environment (a CI job's variables, its tokens) reaches the tools under test.
for (const key of Object.keys(process.env)) {
  if (!["PATH", "HOME", "TMPDIR", "NODE_TEST_CONTEXT"].includes(key)) delete process.env[key]
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

test("gh_open_pr reports head_moved and leaves an existing remote branch untouched", async (t) => {
  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.GIT_CONFIG_GLOBAL = "/dev/null"
  process.env.GIT_CONFIG_NOSYSTEM = "1"

  const root = mkdtempSync(path.join(tmpdir(), "tools-gh-open-pr-"))
  const prevCwd = process.cwd()
  t.after(() => {
    process.chdir(prevCwd)
    rmSync(root, { recursive: true, force: true })
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const bare = path.join(root, "remote.git")
  const work = path.join(root, "work")
  mkdirSync(bare)
  git(bare, "init", "--bare", "-q")
  mkdirSync(work)
  git(work, "init", "-q")
  git(work, "config", "user.name", "t")
  git(work, "config", "user.email", "t@example.invalid")
  git(work, "checkout", "-q", "-b", "main")
  writeFileSync(path.join(work, "a.txt"), "a")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "main")
  git(work, "remote", "add", "origin", bare)
  git(work, "push", "-q", "-u", "origin", "main")

  git(work, "checkout", "-q", "-b", "other")
  writeFileSync(path.join(work, "b.txt"), "b")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "other")
  const otherSha = git(work, "rev-parse", "HEAD")
  git(work, "push", "-q", "origin", "HEAD:refs/heads/bot/fix-9")
  git(work, "checkout", "-q", "main")
  writeFileSync(path.join(work, "a.txt"), "changed")

  process.chdir(work)
  const { buildToolset } = await import(`./tools.mjs?case=${Date.now()}`)
  const { impls } = buildToolset(["gh_open_pr"], {})
  const out = await impls.gh_open_pr({ branch: "bot/fix-9", title: "t", body: "b" })

  assert.match(out, /head_moved/)

  // Names outside bot/, and branches this run did not create, are left alone.
  git(work, "checkout", "-q", "main")
  git(work, "branch", "bot/theirs", "main")
  git(work, "branch", "feature", "main")
  const refs = () => git(work, "for-each-ref", "--format=%(refname) %(objectname)") + git(bare, "for-each-ref")
  const before = refs()
  for (const branch of ["main", "feature", "bot/", "bot/theirs", "refs/heads/main", "-f"]) {
    const refused = await impls.gh_open_pr({ branch, title: "t", body: "b" })
    assert.match(refused, /^\(refused/, branch)
  }
  assert.equal(refs(), before)

  // Checked out already, but not created by this run: still not ours.
  git(work, "checkout", "-q", "bot/theirs")
  writeFileSync(path.join(work, "a.txt"), "on theirs")
  const current = refs()
  assert.match(await impls.gh_open_pr({ branch: "bot/theirs", title: "t", body: "b" }), /^\(refused/)
  assert.equal(refs(), current)

  // A branch this run created is accepted again once it is the current one.
  const bin = path.join(root, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  process.env.PATH = `${bin}:${process.env.PATH}`
  const tip = () => git(work, "ls-remote", "origin", "refs/heads/bot/mine").split("\t")[0]
  await impls.gh_open_pr({ branch: "bot/mine", title: "first", body: "b" })
  const first = tip()
  writeFileSync(path.join(work, "a.txt"), "again")
  await impls.gh_open_pr({ branch: "bot/mine", title: "second", body: "b" })
  assert.notEqual(tip(), first)
  assert.equal(git(work, "rev-parse", "bot/mine^"), first)
  const remoteSha = git(work, "ls-remote", "origin", "refs/heads/bot/fix-9").split("\t")[0]
  assert.equal(remoteSha, otherSha)
})
