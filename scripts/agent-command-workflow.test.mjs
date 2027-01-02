// The command lane installs, builds and runs the default branch's tooling; a PR
// head is only read and edited. The workflow's shell steps are run for real on a
// local repository.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const YML = read(".github/workflows/agent-command.yml")
const STEPS = YML.slice(YML.indexOf("\n    steps:\n")).split(/\n(?= {6}- )/).slice(1)
const named = name => STEPS.findIndex(s => s.includes(name))
const paths = yml => yml.match(/^ {2}REVIEW_CONFIG_PATHS: (.+)$/m)[1]

/** The shell of a step's `run: |` block. */
const script = name => {
  const step = STEPS[named(name)]
  return step.slice(step.indexOf("run: |\n") + 7).replace(/^ {10}/gm, "").replace(/\n {0,8}#[^\n]*(?=\n|$)/g, "")
}

/** A repository whose `feature` branch is a PR head, cloned on the default branch. */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "command-lane-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = join(dir, "origin")
  const clone = join(dir, "clone")
  const gitIn = cwd => (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim()
  const write = (root, path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  execFileSync("git", ["init", "--quiet", "-b", "main", origin])
  const up = gitIn(origin)
  write(origin, ".github/tool", "default")
  write(origin, "scripts/a.mjs", "default")
  write(origin, "scripts/default-instructions.sh", read("scripts/default-instructions.sh"))
  write(origin, "pkg/AGENTS.md", "default")
  up("add", "-A")
  up("commit", "--quiet", "-m", "base")
  up("checkout", "--quiet", "-b", "feature")
  write(origin, "scripts/a.mjs", "head")
  write(origin, "scripts/added.mjs", "head")
  write(origin, "AGENTS.md", "head")
  write(origin, "src.txt", "head")
  write(origin, "pkg/AGENTS.md", "head")
  up("add", "-A")
  up("commit", "--quiet", "-m", "pr")
  up("checkout", "--quiet", "main")
  execFileSync("git", ["clone", "--quiet", origin, clone])

  const bin = join(dir, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/gh.log"
case "$*" in
  *permission*) echo "$FAKE_PERMISSION" ;;
  *isCrossRepository*) echo "$FAKE_FORK" ;;
esac
`, { mode: 0o755 })
  const run = (name, env = {}) =>
    spawnSync("bash", ["-eo", "pipefail", "-c", script(name)], {
      cwd: clone,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_ENV: join(dir, "env"),
        RUNNER_TEMP: dir,
        REVIEW_CONFIG_PATHS: paths(YML),
        REPO: "o/r",
        NUMBER: "7",
        IS_PR: "true",
        ...env,
      },
    })
  const log = () => (existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8") : "")
  return { dir, clone, git: gitIn(clone), write: (p, text) => write(clone, p, text), run, log }
}

test("nothing is installed, built or run from a PR head", () => {
  const checkout = STEPS[named("Checkout the default branch")]
  assert.ok(checkout.includes("ref: ${{ github.event.repository.default_branch }}"))
  const head = named("Check out the PR head")
  for (const name of ["Install dependencies", "Build git-cas", "Parse command", "Compose sandbox", "Build local agentproto CLI"]) {
    assert.ok(named(name) !== -1 && named(name) < head, name)
  }
  assert.deepEqual(STEPS.slice(head).filter(s => /^ +(run: )?(pnpm|npm|yarn|turbo) /m.test(s)), [])
  assert.ok(named("Report files left out") < named("Commit + push"))
  assert.ok(named("Report files left out") < named("Stamp PR provenance"))
  assert.equal(paths(YML), paths(read(".github/workflows/ci.yml")))
})

test("only a writer may run a command, and not on a fork's PR", t => {
  assert.ok(named("Require write access") < named("Checkout the default branch"))
  for (const [permission, fork, ok] of [["admin", "false", true], ["write", "false", true], ["read", "false", false], ["none", "false", false], ["write", "true", false]]) {
    const f = fixture(t)
    const result = f.run("Require write access", { ACTOR: "someone", FAKE_PERMISSION: permission, FAKE_FORK: fork })
    assert.equal(result.status === 0, ok, `${permission} fork=${fork}: ${result.stderr}`)
    assert.equal(/issues\/7\/comments/.test(f.log()), !ok, "a refusal is said on the thread")
  }
})

test("a PR head is edited with the default branch's tooling, and what is left out is said", t => {
  const f = fixture(t)
  const head = f.run("Check out the PR head", { HEAD_REF: "feature" })
  assert.equal(head.status, 0, head.stderr)
  const tools = readFileSync(join(f.dir, "output"), "utf8").match(/^tools=(\w+)$/m)[1]
  assert.equal(readFileSync(join(f.clone, "scripts/a.mjs"), "utf8"), "default")
  assert.equal(existsSync(join(f.clone, "scripts/added.mjs")), false)
  assert.equal(existsSync(join(f.clone, "AGENTS.md")), false)
  assert.equal(readFileSync(join(f.clone, "pkg/AGENTS.md"), "utf8"), "default")
  assert.equal(readFileSync(join(f.clone, "src.txt"), "utf8"), "head")
  assert.equal(f.git("rev-parse", "--abbrev-ref", "HEAD"), "feature")

  f.write("src.txt", "fixed")
  f.write("scripts/a.mjs", "edited")
  f.write("scripts/new.mjs", "new")
  // A write the dispatcher's tools refused: nothing in the tree to show for it.
  writeFileSync(join(f.dir, "refused-writes"), ".github/tool\n")
  const restore = f.run("Report files left out", { TOOLS_SHA: tools })
  assert.equal(restore.status, 0, restore.stderr)
  assert.match(f.log(), /issues\/7\/comments[\s\S]*Not delivered[\s\S]*- \.github\/tool\n- scripts\/a\.mjs\n- scripts\/new\.mjs/)
  assert.equal(readFileSync(join(f.clone, "scripts/a.mjs"), "utf8"), "default")
  assert.equal(existsSync(join(f.clone, "scripts/new.mjs")), false)

  // Pinned paths that git ignores, and that are there, must not fail the step.
  writeFileSync(join(f.clone, ".git/info/exclude"), ".agentproto\n.npmrc\n")
  f.write(".agentproto/state", "ignored")
  f.write(".npmrc", "ignored")
  const stage = script("Commit + push").match(/git add -A[^\n]*\n\s*git reset -q [^\n]+/)[0]
  execFileSync("bash", ["-e", "-c", stage], { cwd: f.clone, stdio: "pipe", env: { ...process.env, REVIEW_CONFIG_PATHS: paths(YML) } })
  assert.equal(f.git("diff", "--cached", "--name-only"), "src.txt")
})

test("the dispatcher's own tools neither run commands nor stage the pinned paths", async t => {
  const { buildToolset, stagePinned } = await import("./lib/tools.mjs")
  const before = process.env.AGENTFLOW_PINNED_PATHS
  t.after(() => {
    if (before === undefined) delete process.env.AGENTFLOW_PINNED_PATHS
    else process.env.AGENTFLOW_PINNED_PATHS = before
  })
  delete process.env.AGENTFLOW_PINNED_PATHS
  assert.ok(buildToolset(["run_command"]).impls.run_command)
  process.env.AGENTFLOW_PINNED_PATHS = ".github scripts"
  assert.deepEqual(Object.keys(buildToolset(["run_command", "write_file"]).impls), ["write_file"])

  const dir = mkdtempSync(join(tmpdir(), "stage-pinned-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim()
  git("init", "--quiet")
  mkdirSync(join(dir, "scripts"))
  writeFileSync(join(dir, ".gitignore"), ".agentproto\n")
  writeFileSync(join(dir, "src"), "base")
  writeFileSync(join(dir, "scripts/a"), "base")
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  mkdirSync(join(dir, ".agentproto"))
  writeFileSync(join(dir, ".agentproto/state"), "ignored")
  writeFileSync(join(dir, "src"), "fixed")
  writeFileSync(join(dir, "scripts/a"), "edited")
  const staged = () => git("diff", "--cached", "--name-only")
  stagePinned(dir, { AGENTFLOW_PINNED_PATHS: "scripts .agentproto" })
  assert.equal(staged(), "src")
  git("reset", "--quiet")
  stagePinned(dir, {})
  assert.equal(staged(), "scripts/a\nsrc", "nothing pinned: everything is staged")
})

test("on an issue too, the pinned paths are set and a refused write is said on the thread", t => {
  const f = fixture(t)
  const head = f.run("Check out the PR head", { IS_PR: "false", HEAD_REF: "main" })
  assert.equal(head.status, 0, head.stderr)
  assert.match(readFileSync(join(f.dir, "env"), "utf8"), /^AGENTFLOW_PINNED_PATHS=\.github scripts \.agents .*AGENTS\.md/m)
  const tools = readFileSync(join(f.dir, "output"), "utf8").match(/^tools=(\w+)$/m)[1]
  writeFileSync(join(f.dir, "refused-writes"), "scripts/a.mjs\n")
  const restore = f.run("Report files left out", { TOOLS_SHA: tools, IS_PR: "false" })
  assert.equal(restore.status, 0, restore.stderr)
  assert.match(f.log(), /issues\/7\/comments[\s\S]*Not delivered[\s\S]*- scripts\/a\.mjs/)
})

test("a branch name is data, never part of a step's script", () => {
  assert.doesNotMatch(script("Resolve target"), /head\.ref/)
})

test("the configuration files are put back before and after the agent, and what it made is removed", t => {
  const f = fixture(t)
  assert.equal(f.run("Check out the PR head", { HEAD_REF: "feature" }).status, 0)
  const tools = readFileSync(join(f.dir, "output"), "utf8").match(/^tools=(\w+)$/m)[1]
  const dirty = () => {
    f.write("AGENTS.md", "edited")
    f.write(".claude/settings.json", "{}")
  }
  const gone = () => {
    assert.equal(existsSync(join(f.clone, "AGENTS.md")), false, "absent from the default branch")
    assert.equal(existsSync(join(f.clone, ".claude/settings.json")), false)
  }
  dirty()
  const before = script("Run agent command").split("node scripts/agent-command.mjs")[0]
  const run = spawnSync("bash", ["-eo", "pipefail", "-c", before], {
    cwd: f.clone,
    encoding: "utf8",
    env: { ...process.env, TOOLS_SHA: tools, REVIEW_CONFIG_PATHS: paths(YML) },
  })
  assert.equal(run.status, 0, run.stderr)
  gone()
  dirty()
  writeFileSync(join(f.clone, ".git/info/exclude"), ".npmrc\n")
  f.write(".npmrc", "ignored")
  const restore = f.run("Report files left out", { TOOLS_SHA: tools })
  assert.equal(restore.status, 0, restore.stderr)
  assert.match(f.log(), /Not delivered[\s\S]*- \.claude\/settings\.json\n- AGENTS\.md/)
  gone()
  assert.equal(existsSync(join(f.clone, ".npmrc")), false, "ignored by git, and made by the agent")
})

test("only /review is routed to the sandbox", t => {
  const dir = mkdtempSync(join(tmpdir(), "command-route-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const verb of ["review", "fix", "pr", "implement", "help"]) {
    const output = join(dir, verb)
    execFileSync(process.execPath, [new URL("agent-command.mjs", import.meta.url).pathname, "--parse-only"], {
      env: { PATH: process.env.PATH, COMMENT_BODY: `/${verb} x`, PR_NUMBER: "7", GITHUB_OUTPUT: output },
    })
    assert.match(readFileSync(output, "utf8"), new RegExp(`^sandboxable=${verb === "review"}$`, "m"), verb)
  }
})

