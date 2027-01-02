// Three guards of the command lane, each run for real with stand-ins for `gh`,
// the model API and the git push.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const here = path => new URL(path, import.meta.url)

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "command-guards-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, "calls.log")
  mkdirSync(join(dir, "bin"))
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\nprintf 'gh %s\\n' "$*" >> "${log}"\ncase "$*" in *permission*) echo "$FAKE_PERMISSION" ;; *) echo https://example.invalid/pr/1 ;; esac\n`, { mode: 0o755 })
  const env = { PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, HOME: dir }
  return { dir, env, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""), log }
}

test("gh_open_pr opens the PR even when the footer cannot be built", t => {
  const { dir, env, calls } = sandbox(t)
  const repo = join(dir, "repo")
  // A checkout where only git-cas is built: no packages/runtime/dist.
  cpSync(here("."), join(repo, "scripts"), { recursive: true })
  mkdirSync(join(repo, "packages/git-cas/dist"), { recursive: true })
  writeFileSync(join(repo, "packages/git-cas/dist/index.mjs"), 'export const casPush = async () => ({ outcome: "pushed" })\n')
  writeFileSync(join(repo, ".gitignore"), "dist\n")
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo })
  git("init", "--quiet", "-b", "main")
  git("add", "-A")
  git("commit", "--quiet", "-m", "base")
  writeFileSync(join(repo, "a.txt"), "a")
  const run = spawnSync(process.execPath, ["--input-type=module", "-e",
    'const { buildToolset } = await import("./scripts/lib/tools.mjs")\n' +
    'console.log(await buildToolset(["gh_open_pr"]).impls.gh_open_pr({ branch: "bot/x", title: "t", body: "b" }))',
  ], { cwd: repo, env, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.match(calls(), /gh pr create --base main --head bot\/x/, run.stdout + run.stderr)
})

/** Runs the dispatcher on an issue with the model API replaced by a recorder. */
function dispatch(t, body, association, extra = {}) {
  const box = sandbox(t)
  const stub = `import { appendFileSync } from "node:fs"
globalThis.fetch = async () => { appendFileSync(${JSON.stringify(box.log)}, "model\\n"); throw new Error("no model in this test") }`
  spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, here("agent-command.mjs").pathname], {
    encoding: "utf8",
    env: {
      ...box.env,
      CLAUDE_CODE_OAUTH_TOKEN: "fake",
      COMMENT_BODY: body,
      ISSUE_NUMBER: "9",
      ISSUE_ASSOCIATION: association,
      AGENTFLOW_PINNED_PATHS: ".github scripts",
      ...extra,
    },
  })
  return box.calls()
}

test("no code is written from an issue opened outside the project", t => {
  for (const body of ["/implement", "/pr do it", "@agentproto-bot please do it"]) {
    for (const association of ["NONE", "CONTRIBUTOR", ""]) {
      const calls = dispatch(t, body, association)
      assert.doesNotMatch(calls, /^model$/m, `${body} ${association}`)
      assert.match(calls, /gh issue comment 9 --body This command does not write code/)
    }
    assert.match(dispatch(t, body, "MEMBER"), /^model$/m, body)
  }
  assert.match(dispatch(t, "/explain why", "NONE"), /^model$/m)
})

/** The issue text `command` gets back, its author having no write access. */
function readsIssue(t, command, association) {
  const box = sandbox(t)
  writeFileSync(join(box.dir, "bin", "gh"), `#!/bin/sh
case "$*" in
  *permission*) echo read ;;
  "issue view"*) echo '{"title":"the title","body":"the body","author":{"login":"s"},"comments":[]}' ;;
esac
`, { mode: 0o755 })
  const stub = `import { appendFileSync } from "node:fs"
let turn = 0
globalThis.fetch = async (url, options) => {
  if (turn++) { appendFileSync(${JSON.stringify(box.log)}, options.body); throw new Error("done") }
  const content = [{ type: "tool_use", id: "t1", name: "gh_get_issue", input: { number: "9" } }]
  return new Response(JSON.stringify({ content, stop_reason: "tool_use", usage: {} }), { headers: { "content-type": "application/json" } })
}`
  spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, here("agent-command.mjs").pathname], {
    encoding: "utf8",
    env: { ...box.env, CLAUDE_CODE_OAUTH_TOKEN: "fake", COMMENT_BODY: command, ISSUE_NUMBER: "9", ISSUE_ASSOCIATION: association, AGENTFLOW_PINNED_PATHS: ".github scripts" },
  })
  return box.calls().slice(box.calls().indexOf("tool_result"))
}

test("/explain reads the issue it was asked on, whoever opened it", t => {
  assert.match(readsIssue(t, "/explain why", "NONE"), /tool_result[\s\S]*the body/)
})

test("a command that writes does not get the text of an author without write access", t => {
  // A collaborator may be read-only: the association lets the command run.
  for (const command of ["/implement", "/pr do it", "@agentproto-bot please do it"]) {
    const result = readsIssue(t, command, "COLLABORATOR")
    assert.match(result, /tool_result[\s\S]*withheld/, command)
    assert.doesNotMatch(result, /the title|the body/, command)
  }
})

test("the sandbox gets a token limited to reading code and writing the review", () => {
  const yml = readFileSync(here("../.github/workflows/agent-command.yml"), "utf8")
  const steps = yml.split(/\n(?= {6}- )/)
  const mint = steps.find(s => s.includes("id: box-token"))
  assert.ok(mint, "a token is minted for the sandbox")
  assert.deepEqual(mint.match(/permission-[a-z-]+: \w+/g), ["permission-contents: read", "permission-pull-requests: write"])
  const run = steps.find(s => s.includes("id: sandbox-verb"))
  // No other token, ever: without the App there is no sandbox at all.
  assert.match(run, /GITHUB_TOKEN: \$\{\{ steps\.box-token\.outputs\.token \}\}\n/)
  assert.doesNotMatch(run.match(/GITHUB_TOKEN: .*/)[0], /secrets\.|steps\.bot\./)
  assert.match(run, /if: steps\.parse\.outputs\.sandboxable == 'true' && vars\.BOT_APP_ID != ''\n/)
  const notice = steps.find(s => s.includes("vars.BOT_APP_ID == ''"))
  assert.match(notice, /if: steps\.parse\.outputs\.sandboxable == 'true' && vars\.BOT_APP_ID == ''\n/)
  assert.match(notice, /issues\/\$NUMBER\/comments/)
  assert.match(yml, /ISSUE_ASSOCIATION: \$\{\{ github\.event\.issue\.author_association \}\}/)
})

// v1 of the token action reads none of its `permission-*` inputs, and says nothing.
test("no token is narrowed with a version of the action that ignores it", () => {
  const files = readdirSync(here("../.github"), { recursive: true }).filter(f => /\.ya?ml$/.test(f))
  assert.ok(files.includes("workflows/agent-command.yml"))
  let narrowed = 0
  for (const file of files) {
    for (const step of readFileSync(here(`../.github/${file}`), "utf8").split(/\n(?= *- )/)) {
      if (!/create-github-app-token@/.test(step) || !/^ +permission-[a-z-]+:/m.test(step)) continue
      narrowed++
      assert.doesNotMatch(step, /create-github-app-token@v1\b/, file)
    }
  }
  assert.ok(narrowed > 0)
})

test("/wiki on an issue needs an author who can write to the repository", t => {
  const wiki = permission => dispatch(t, "/wiki Home: x", "CONTRIBUTOR", { ISSUE_AUTHOR: "someone", FAKE_PERMISSION: permission })
  for (const permission of ["read", "none", ""]) {
    const calls = wiki(permission)
    assert.doesNotMatch(calls, /^model$/m, permission)
    assert.match(calls, /collaborators\/someone\/permission[\s\S]*gh issue comment 9 --body `\/wiki` needs/)
  }
  for (const permission of ["write", "admin"]) assert.match(wiki(permission), /^model$/m, permission)
  assert.match(readFileSync(here("../.github/workflows/agent-command.yml"), "utf8"), /ISSUE_AUTHOR: \$\{\{ github\.event\.issue\.user\.login \}\}/)
})

