import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"

import { CAS_STOP_RULE } from "../../../packages/git-cas/dist/index.mjs"
import {
  bootstrapBlock,
   commitDeliveryBlock, restOpenPrBlock } from "./sandbox-agent.mjs"

const SHA = "0123456789abcdef0123456789abcdef01234567"

test("commitDeliveryBlock leases the existing branch head and states the stop rule", () => {
  const text = commitDeliveryBlock({ branch: "feature/x", expectedSha: SHA })
  assert.match(text, /--force-with-lease=refs\/heads\/feature\/x:0123456789abcdef0123456789abcdef01234567/)
  assert.ok(text.includes(CAS_STOP_RULE))
  assert.doesNotMatch(text, /git push origin "HEAD:feature\/x"/)
})

test("commitDeliveryBlock without a head SHA never falls back to a plain push", () => {
  const text = commitDeliveryBlock({ branch: "feature/x" })
  assert.doesNotMatch(text, /git push/)
  assert.ok(text.includes(CAS_STOP_RULE))
  assert.match(text, /reporting `head_moved`/)
})

test("restOpenPrBlock leases an absent branch and states the stop rule", () => {
  const text = restOpenPrBlock({ repo: "o/r", branch: "bot/fix-7", base: "main" })
  assert.match(text, /--force-with-lease=refs\/heads\/bot\/fix-7:(?:\s|$)/m)
  assert.ok(text.includes(CAS_STOP_RULE))
  assert.match(text, /fresh branch name/)
})

test("restOpenPrBlock leases a reused stacked branch on its observed tip", () => {
  const text = restOpenPrBlock({
    repo: "o/r",
    branch: "bot/fix-7",
    base: "main",
    expected: { sha: SHA },
  })
  assert.match(text, /--force-with-lease=refs\/heads\/bot\/fix-7:0123456789abcdef0123456789abcdef01234567/)
  assert.ok(text.includes(CAS_STOP_RULE))
  assert.doesNotMatch(text, /fresh branch name/)
})

/** The bootstrap's shell block, run for real in a clone of a local repository. */
function runBootstrap(block, { origin, dir }) {
  const script = block
    .match(/```bash\n([\s\S]*?)\n\s*```/)[1]
    .replace(/git clone "[^"]+" repo/, `git clone --quiet "${origin}" repo`)
  return spawnSync("bash", ["-c", script + " && git status --porcelain"], { cwd: dir, encoding: "utf8" })
}

function prRepository() {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-"))
  const origin = join(dir, "origin")
  const git = (...args) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", ...args])
  const write = (path, text) => {
    mkdirSync(dirname(join(origin, path)), { recursive: true })
    writeFileSync(join(origin, path), text)
  }
  execFileSync("git", ["init", "--quiet", "-b", "main", origin])
  write(".github/tool.mjs", "default")
  write("scripts/a.mjs", "default")
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  git("checkout", "--quiet", "-b", "feature")
  write(".github/tool.mjs", "head")
  write("scripts/added.mjs", "head")
  write("src.txt", "head")
  git("add", "-A")
  git("commit", "--quiet", "-m", "pr")
  git("update-ref", "refs/pull/7/head", "HEAD")
  git("checkout", "--quiet", "main")
  return { dir, origin }
}

test("bootstrapBlock: the review box runs the default branch's tools on the PR's diff", () => {
  const repo = prRepository()
  const block = bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true })
  const run = runBootstrap(block, repo)
  assert.equal(run.status, 0, run.stderr)
  const clone = join(repo.dir, "repo")
  assert.equal(readFileSync(join(clone, ".github/tool.mjs"), "utf8"), "default")
  assert.equal(existsSync(join(clone, "scripts/added.mjs")), false)
  assert.equal(readFileSync(join(clone, "src.txt"), "utf8"), "head")
  const diff = execFileSync("git", ["-C", clone, "diff", "--name-only", "origin/main...HEAD"], { encoding: "utf8" })
  assert.deepEqual(diff.trim().split("\n"), [".github/tool.mjs", "scripts/added.mjs", "src.txt"])
  assert.match(block, /stop: read no skill/)
  assert.doesNotMatch(bootstrapBlock({ repo: "o/r", prNumber: 7 }), /git restore/)
})

test("bootstrapBlock: a failed replacement leaves no tool to run", () => {
  const repo = prRepository()
  const block = bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true }).replace(
    "--source=origin/HEAD",
    "--source=no-such-ref",
  )
  const run = runBootstrap(block, repo)
  assert.notEqual(run.status, 0)
  assert.match(run.stdout, /BOOTSTRAP FAILED/)
  assert.equal(existsSync(join(repo.dir, "repo", ".github")), false)
  assert.equal(existsSync(join(repo.dir, "repo", "scripts")), false)
})

