import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"

import { CAS_STOP_RULE } from "../../../packages/git-cas/dist/index.mjs"
import {
  bootstrapBlock,
  restPostReviewBlock,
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

/** `extra`: path → [content on main, content on the PR head]; null = absent there. */
function prRepository(extra = {}) {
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
  for (const [path, [base]] of Object.entries(extra)) if (base !== null) write(path, base)
  write("scripts/default-instructions.sh", readFileSync(new URL("../../../scripts/default-instructions.sh", import.meta.url), "utf8"))
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  git("checkout", "--quiet", "-b", "feature")
  write(".github/tool.mjs", "head")
  write("scripts/added.mjs", "head")
  write("src.txt", "head")
  for (const [path, [, head]] of Object.entries(extra)) write(path, head)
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

test("bootstrapBlock: a failed replacement leaves no project configuration either", () => {
  const repo = prRepository({ "AGENTS.md": ["default", "head"], ".claude/settings.json": [null, "head"], "pkg/AGENTS.md": [null, "head"] })
  const block = bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true }).replace(
    "--source=origin/HEAD",
    "--source=no-such-ref",
  )
  assert.notEqual(runBootstrap(block, repo).status, 0)
  for (const path of ["AGENTS.md", ".claude/settings.json", "pkg/AGENTS.md"]) {
    assert.equal(existsSync(join(repo.dir, "repo", path)), false, path)
  }
})

/** Runs a delivery's shell block in the box clone, with `curl` replaced by a recorder. */
function deliver(block, repo) {
  const clone = join(repo.dir, "repo")
  const bin = join(repo.dir, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "curl"), `#!/bin/sh\ncat > "${repo.dir}/comment.json"\n`, { mode: 0o755 })
  const script = block
    .match(/```bash\n([\s\S]*?)\n\s*```/)[1]
    .split("\n")
    .filter((line) => !/git push|deliver-artifact|--kind|--url|pr\.json/.test(line))
    .join("\n")
    .replace(/git config user\.name[^\n]*/, "git config user.name t && git config user.email t@t")
  const run = spawnSync("bash", ["-c", script], {
    cwd: clone,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  const git = (...args) => execFileSync("git", ["-C", clone, ...args], { encoding: "utf8" }).trim()
  const comment = existsSync(join(repo.dir, "comment.json"))
    ? JSON.parse(readFileSync(join(repo.dir, "comment.json"), "utf8")).body
    : null
  return { run, git, comment, clone }
}

const DELIVERIES = {
  commit: (pinned) =>
    commitDeliveryBlock({ branch: "feature", expectedSha: "a".repeat(40), pinned, repo: "o/r", prNumber: 7 }),
  pr: (pinned) => restOpenPrBlock({ repo: "o/r", branch: "bot/fix-7", base: "feature", pinned, prNumber: 7 }),
}

for (const [mode, delivery] of Object.entries(DELIVERIES)) {
  const boot = () => {
    const repo = prRepository()
    const run = runBootstrap(bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true }), repo)
    assert.equal(run.status, 0, run.stderr)
    return repo
  }

  test(`${mode} delivery: the default branch's tools stay out of the commit`, () => {
    const repo = boot()
    writeFileSync(join(repo.dir, "repo", "src.txt"), "fixed")
    const { run, git, comment } = deliver(delivery(true), repo)
    assert.equal(run.status, 0, run.stderr)
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "src.txt")
    assert.equal(git("show", "HEAD:.github/tool.mjs"), "head")
    assert.equal(git("show", "HEAD:scripts/added.mjs"), "head")
    assert.equal(comment, null, "nothing to report for an untouched folder")
  })

  test(`${mode} delivery: an edit to a pinned folder is refused out loud`, () => {
    const repo = boot()
    const clone = join(repo.dir, "repo")
    writeFileSync(join(clone, "src.txt"), "fixed")
    writeFileSync(join(clone, ".github/tool.mjs"), "edited")
    writeFileSync(join(clone, "scripts/new.mjs"), "new")
    const { run, git, comment } = deliver(delivery(true), repo)
    assert.equal(run.status, 0, run.stderr)
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "src.txt")
    assert.match(comment, /Not delivered/)
    assert.match(comment, /^- \.github\/tool\.mjs$/m)
    assert.match(comment, /^- scripts\/new\.mjs$/m)
  })

  test(`${mode} delivery: only refused edits commit nothing`, () => {
    const repo = boot()
    writeFileSync(join(repo.dir, "repo", "scripts/a.mjs"), "edited")
    const head = execFileSync("git", ["-C", join(repo.dir, "repo"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    const { run, git, comment } = deliver(delivery(true), repo)
    assert.match(run.stdout, /NOTHING TO DELIVER/)
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.match(comment, /^- scripts\/a\.mjs$/m)
  })

  test(`${mode} delivery: unpinned boxes commit everything, as before`, () => {
    assert.match(delivery(false), /git add -A && git commit/)
    assert.doesNotMatch(delivery(false), /exclude|REFUSED/)
  })
}

/** Runs a delivery's WHOLE block in the box clone, recording what it would push or open. */
function deliverAll(block, repo) {
  const bin = join(repo.dir, "all")
  mkdirSync(bin, { recursive: true })
  const log = join(repo.dir, "sent.log")
  const real = (name) => execFileSync("which", [name], { encoding: "utf8" }).trim()
  const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  fake("git", `case "$1" in push) echo push >> "${log}"; exit 0 ;; esac\nexec "${real("git")}" "$@"`)
  fake("node", `case "$1" in *deliver-artifact*) echo open-pr >> "${log}"; exit 0 ;; esac\nexec "${process.execPath}" "$@"`)
  fake("curl", "cat >/dev/null")
  const script = block
    .match(/```bash\n([\s\S]*?)\n\s*```/)[1]
    .replace(/git config user\.name[^\n]*/, "git config user.name t && git config user.email t@t")
  const clone = join(repo.dir, "repo")
  writeFileSync(join(clone, ".git/info/exclude"), "pr.json\npr-body.md\n")
  writeFileSync(join(clone, "pr-body.md"), "body")
  const run = spawnSync("bash", ["-c", script], {
    cwd: clone,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  return { run, sent: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] }
}

for (const [mode, delivery, expected] of [
  ["commit", DELIVERIES.commit, ["push"]],
  ["pr", DELIVERIES.pr, ["push", "open-pr"]],
]) {
  const boot = () => {
    const repo = prRepository()
    assert.equal(runBootstrap(bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true }), repo).status, 0)
    return repo
  }

  test(`${mode} delivery: with nothing to deliver, nothing is pushed or opened`, () => {
    const repo = boot()
    writeFileSync(join(repo.dir, "repo", "scripts/a.mjs"), "edited")
    const { run, sent } = deliverAll(delivery(true), repo)
    assert.match(run.stdout, /NOTHING TO DELIVER/)
    assert.deepEqual(sent, [])
  })

  test(`${mode} delivery: a real change is sent`, () => {
    const repo = boot()
    writeFileSync(join(repo.dir, "repo", "src.txt"), "fixed")
    assert.deepEqual(deliverAll(delivery(true), repo).sent, expected)
  })
}

for (const [mode, delivery] of Object.entries(DELIVERIES)) {
  test(`${mode} delivery: the project configuration is the default branch's and is not delivered`, () => {
    const repo = prRepository({ "AGENTS.md": ["default", "head"], ".mcp.json": [null, "head"] })
    assert.equal(runBootstrap(bootstrapBlock({ repo: "o/r", prNumber: 7, defaultTools: true }), repo).status, 0)
    const clone = join(repo.dir, "repo")
    assert.equal(readFileSync(join(clone, "AGENTS.md"), "utf8"), "default")
    assert.equal(existsSync(join(clone, ".mcp.json")), false)
    writeFileSync(join(clone, "src.txt"), "fixed")
    writeFileSync(join(clone, "AGENTS.md"), "edited")
    // A configuration file the default branch does not have, made by the agent.
    writeFileSync(join(clone, "opencode.json"), "{}")
    // A configuration path that git ignores, and that is there.
    writeFileSync(join(clone, ".git/info/exclude"), ".agentproto\n")
    mkdirSync(join(clone, ".agentproto"), { recursive: true })
    writeFileSync(join(clone, ".agentproto/state"), "ignored")
    const { run, git, comment } = deliver(delivery(true), repo)
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(run.stderr, /ignored by one of your/)
    assert.equal(git("show", "--name-only", "--format=", "HEAD"), "src.txt")
    assert.equal(git("show", "HEAD:AGENTS.md"), "head")
    assert.equal(git("show", "HEAD:.mcp.json"), "head")
    assert.match(comment, /^- AGENTS\.md$/m)
    assert.match(comment, /^- opencode\.json$/m)
  })
}


test("the sandbox review payload names the commit read when the job gives it", () => {
  const sha = "a".repeat(40)
  assert.match(restPostReviewBlock({ repo: "o/r", prNumber: 7, headSha: sha }), new RegExp(`commit_id:"${sha}"`))
  assert.doesNotMatch(restPostReviewBlock({ repo: "o/r", prNumber: 7 }), /commit_id/)
})
