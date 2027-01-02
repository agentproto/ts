// The review, gate, fix and merge jobs work on a PR head. What they install,
// build and run comes from the default branch, and none of it is committed.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const DEFAULT = "${{ github.event.repository.default_branch }}"
const TO_DEFAULT = "git checkout --quiet --detach FETCH_HEAD"
const TAKE = "git restore --source=FETCH_HEAD --worktree -- .github scripts"

// Anything that executes a file of the checkout.
const RUNS = /\b(node|bash) +(--\S+ +)*\.?\/?(\.github|scripts)\/|import\("\.\/scripts\/|require\('\.\/\.github\/|uses: \.\/\.github\/actions\/agentproto-run/
const BUILDS = /^ +(pnpm|npm|yarn|turbo) (?!config)/m

const configPaths = () => read(".github/workflows/ci.yml").match(/^ {2}REVIEW_CONFIG_PATHS: (.+)$/m)[1].split(" ")

const code = text => text.replace(/^ *#.*$/gm, "")

function job(yml, name) {
  const from = yml.indexOf(`\n  ${name}:\n`)
  assert.notEqual(from, -1, name)
  const next = yml.slice(from + 1).search(/\n {2}[a-z-]+:\n/)
  return code(next === -1 ? yml.slice(from) : yml.slice(from, from + 1 + next))
}

const stepsOf = block => block.split(/\n(?= {6}- )/).slice(1)

/** Every build happens on the default branch's tree, inside one step. */
function assertBuildsOnDefault(steps, name) {
  for (const step of steps.filter(s => BUILDS.test(s))) {
    const from = step.indexOf(TO_DEFAULT)
    const back = step.indexOf('git checkout --quiet --no-overwrite-ignore "$AT"')
    assert.ok(from !== -1 && back > from, `${name}: a build outside the default branch:\n${step}`)
    assert.ok(step.search(BUILDS) > from, `${name}: builds before switching`)
    assert.doesNotMatch(step.slice(back), BUILDS, `${name}: builds after switching back`)
  }
}

for (const name of ["describe", "pr-review", "review-gate", "pr-fix", "auto-merge"]) {
  test(`${name}: nothing of the PR head is built or run as harness`, () => {
    const block = job(read(".github/workflows/ci.yml"), name)
    const steps = stepsOf(block)
    const boot = steps.find(s => s.includes("actions/checkout@v5"))
    assert.ok(boot.includes(`ref: ${DEFAULT}`), `${name}: the first local action comes from the default branch`)
    const taken = steps.findIndex(s => s.includes(TAKE))
    assert.notEqual(taken, -1, `${name}: takes the harness`)
    const early = steps.slice(0, taken).filter(s => RUNS.test(s))
    assert.deepEqual(early, [], `${name}: runs a checkout file before taking the harness`)
    assert.ok(steps.slice(taken).some(s => RUNS.test(s)), `${name}: the check sees what it guards`)
    assertBuildsOnDefault(steps, name)
    for (const step of steps.filter(s => code(s).includes("git add -A"))) {
      assert.match(code(step), /git add -A -- \.\n +git reset -q ("\$HEAD_SHA" )?-- (\.changeset )?\.github scripts \$REVIEW_CONFIG_PATHS\n/, `${name}: stages without unstaging the pinned paths`)
    }
  })
}

for (const name of ["free-review", "claude-cloud-smoke"]) test(`manual ${name}: builds the default branch, then checks the head out`, () => {
  const block = job(read(".github/workflows/agentic-review-manual.yml"), name)
  const steps = stepsOf(block)
  assert.ok(steps.find(s => s.includes("actions/checkout@v5")).includes(`ref: ${DEFAULT}`))
  const head = steps.findIndex(s => s.includes("refs/pull/$PR_NUMBER/head"))
  assert.notEqual(head, -1)
  assert.ok(steps[head].includes(`DEFAULT_BRANCH: ${DEFAULT}`))
  assert.ok(steps[head].includes("PR_NUMBER: ${{ inputs.pr_number }}"))
  const order = [
    'git fetch --quiet origin "refs/pull/$PR_NUMBER/head"',
    "git checkout --quiet --no-overwrite-ignore --detach FETCH_HEAD",
    'git fetch --quiet origin "$DEFAULT_BRANCH"',
    TAKE,
  ].map(line => steps[head].indexOf(line))
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), `${name}: head, then harness: ${order}`)
  const lanes = steps.findIndex(s => s.includes("node scripts/review-lanes.mjs"))
  if (name === "free-review") assert.ok(lanes > head, "lanes are resolved with the harness in place")
  assert.deepEqual(steps.slice(0, head).filter(s => RUNS.test(s)), [])
  assert.ok(steps.slice(0, head).some(s => BUILDS.test(s)))
  assert.deepEqual(steps.slice(head).filter(s => BUILDS.test(s)), [])
})

test("pr-fix builds only while the fix budget lasts", () => {
  const steps = stepsOf(job(read(".github/workflows/ci.yml"), "pr-fix"))
  const builds = steps.filter(s => BUILDS.test(s))
  assert.equal(builds.length, 1)
  assert.match(builds[0], /steps\.budget\.outputs\.exhausted != 'true'/)
  assert.ok(steps.indexOf(builds[0]) > steps.findIndex(s => s.includes("id: budget")))
})

test("every place that takes the scripts also takes the project config", () => {
  assert.ok(configPaths().includes("AGENTS.md"))
  for (const file of [".github/workflows/ci.yml", ".github/workflows/agentic-review-manual.yml"]) {
    const yml = read(file)
    const count = needle => yml.split(needle).length - 1
    assert.equal(count("for p in $REVIEW_CONFIG_PATHS; do"), count(TAKE), file)
    assert.equal(count("bash scripts/default-instructions.sh FETCH_HEAD"), count(TAKE), file)
  }
})

test("cleaning the pinned paths removes ignored files too", () => {
  for (const file of ["ci.yml", "agent-command.yml"]) {
    const cleans = code(read(`.github/workflows/${file}`)).match(/git clean .*/g)
    assert.ok(cleans.length, file)
    for (const clean of cleans) assert.match(clean, /^git clean -ffdxq -- \.github scripts \$REVIEW_CONFIG_PATHS$/, file)
  }
})

test("pr-fix says which edits it leaves out", t => {
  const step = stepsOf(job(read(".github/workflows/ci.yml"), "pr-fix")).find(s => s.includes("id: fixpush"))
  const script = step.slice(step.indexOf('if [ -n "$TOOLS_SHA" ]'), step.indexOf("if git diff --cached --quiet"))
  const dir = mkdtempSync(join(tmpdir(), "left-out-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, "repo")
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim()
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  execFileSync("git", ["init", "--quiet", repo])
  write("scripts/a.mjs", "default")
  write("AGENTS.md", "default")
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  const tools = git("rev-parse", "HEAD")
  write("scripts/a.mjs", "head")
  git("commit", "--quiet", "-am", "pr")
  write("scripts/a.mjs", "default")
  mkdirSync(join(dir, "bin"))
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\nprintf '%s' "$5" > "${dir}/body"\n`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir, PR_NUMBER: "7", TOOLS_SHA: tools, REVIEW_CONFIG_PATHS: configPaths().join(" ") }
  const run = () => execFileSync("bash", ["-e", "-c", script], { cwd: repo, env })
  run()
  assert.equal(existsSync(join(dir, "body")), false, "the default branch's own files are not edits")
  write("AGENTS.md", "edited")
  write("scripts/new.mjs", "new")
  run()
  assert.match(readFileSync(join(dir, "body"), "utf8"), /^- AGENTS\.md\n- scripts\/new\.mjs$/m)
})


test("staging leaves the pinned paths out, including ones git ignores", t => {
  const yml = read(".github/workflows/ci.yml")
  const steps = ["pr-review", "review-gate", "pr-fix"].flatMap(name => stepsOf(job(yml, name))).filter(s => code(s).includes("git add -A"))
  assert.equal(steps.length, 3)
  for (const step of steps) {
    const lines = code(step).split("\n").map(l => l.trim()).filter(l => /^git (add -A|reset -q) /.test(l))
    const dir = mkdtempSync(join(tmpdir(), "stage-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim()
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    execFileSync("git", ["init", "--quiet", dir])
    write(".gitignore", ".agentproto\n.claude\n.npmrc\n")
    write("src/a", "base")
    write("AGENTS.md", "base")
    write(".claude/tracked", "base")
    git("add", "-A")
    git("add", "-f", ".claude/tracked")
    git("commit", "--quiet", "-m", "base")
    const env = { ...process.env, HEAD_SHA: git("rev-parse", "HEAD"), REVIEW_CONFIG_PATHS: configPaths().join(" ") }
    const handover = step.includes("id: handover")
    if (handover) {
      write("AGENTS.md", "committed after the reviewed head")
      git("commit", "--quiet", "-am", "later")
    }
    write("src/a", "fixed")
    write("AGENTS.md", "edited")
    write(".claude/tracked", "edited")
    write(".agentproto/state", "ignored")
    write(".npmrc", "ignored")
    write("scripts/new.mjs", "new")
    write(".changeset/x.md", "x")
    execFileSync("bash", ["-e", "-c", lines.join("\n")], { cwd: dir, env, stdio: "pipe" })
    const staged = git("diff", "--cached", "--name-only", ...(handover ? [env.HEAD_SHA] : [])).split("\n")
    assert.deepEqual(staged, step.includes("id: fixes") ? ["src/a"] : [".changeset/x.md", "src/a"])
  }
})

for (const name of ["free-review", "claude-cloud-smoke"]) test(`manual ${name}: a pull request from another repository is refused first`, t => {
  const [first] = stepsOf(job(read(".github/workflows/agentic-review-manual.yml"), name))
  assert.match(first, /Refuse a pull request from another repository/)
  const script = first.slice(first.indexOf("run: |\n") + 7).replace(/^ {10}/gm, "")
  const bin = mkdtempSync(join(tmpdir(), "manual-fork-"))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "$FAKE_FORK"\n', { mode: 0o755 })
  for (const [answer, ok] of [["false", true], ["true", false], ["", false]]) {
    const run = () => execFileSync("bash", ["-eo", "pipefail", "-c", script], {
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_FORK: answer, PR_NUMBER: "7", GITHUB_REPOSITORY: "o/r" },
      stdio: "pipe",
    })
    if (ok) run()
    else assert.throws(run, `answer "${answer}"`)
  }
})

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
  assert.equal(text("AGENTS.md"), "root of the PR", "the root is REVIEW_CONFIG_PATHS'")

  // pr-review goes to the default branch to build, then comes back.
  const release = read(".github/workflows/ci.yml").match(/^ +(git ls-files -v .+--stdin)$/m)[1]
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
  assert.deepEqual(report("true").trim().split("\n").sort(), ["pkg/AGENTS.md", "pkg/sub dir/CLAUDE.md"].map(p => `::warning::NOT DELIVERED (instruction file in a subfolder): ${p}`))
  git("add", "-A", "--", ".", ":(exclude)AGENTS.md")
  git("commit", "--quiet", "-m", "fix")
  assert.equal(git("show", "--name-only", "--format=", "HEAD"), "pkg/x.ts")
  assert.equal(git("show", "HEAD:pkg/AGENTS.md"), git("show", `${head}:pkg/AGENTS.md`))
})


test("every delivery logs the instruction files in subfolders it leaves out", () => {
  const count = (file, text) => read(file).split(text).length - 1
  assert.equal(count(".github/workflows/ci.yml", "default-instructions.sh --report"), 3)
  assert.equal(count(".github/workflows/agent-command.yml", "default-instructions.sh --report"), 1)
  assert.equal(count(".github/agentproto-workflows/lib/sandbox-agent.mjs", "default-instructions.sh --report"), 1)
})
