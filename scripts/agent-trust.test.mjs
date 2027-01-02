// What the dispatcher's lane acts on, and what it may write to GitHub: run on the
// real tools with a fake `gh` that answers and records.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

// Nothing from the caller's environment (a CI job's variables, its tokens) reaches the tools under test.
for (const key of Object.keys(process.env)) {
  if (!["PATH", "HOME", "TMPDIR", "NODE_TEST_CONTEXT"].includes(key)) delete process.env[key]
}

const dir = mkdtempSync(join(tmpdir(), "agent-trust-"))
const log = join(dir, "gh.log")
const reply = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value))
const review = (id, association, login, body, type = "User") =>
  ({ id, state: "CHANGES_REQUESTED", body, author_association: association, user: { login, type } })
reply("reviews.json", [review(1, "MEMBER", "m", "member review"), review(2, "NONE", "s", "STRANGER REVIEW")])
reply("comments.json", [
  { pull_request_review_id: 1, path: "a", line: 1, body: "member line", author_association: "MEMBER", user: { login: "m" } },
  { pull_request_review_id: 1, path: "a", line: 2, body: "STRANGER LINE", author_association: "NONE", user: { login: "s" } },
])
const comment = (association, login, body) => ({ authorAssociation: association, author: { login }, body })
reply("issue.json", {
  title: "the title",
  author: { login: "writer" },
  body: "the body",
  comments: [comment("OWNER", "o", "owner comment"), comment("CONTRIBUTOR", "s", "STRANGER COMMENT")],
})
writeFileSync(join(dir, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *"collaborators/writer/permission"*) echo write ;;
  *"collaborators/reader/permission"*) echo read ;;
  *reviews*) cat "${dir}/reviews.json" ;;
  *"/comments") cat "${dir}/comments.json" ;;
  "pr view"*) cat "${dir}/issue.json" ;;
  "issue view"*) cat "${dir}/issue.json" ;;
esac
`, { mode: 0o755 })
process.env.PATH = `${dir}${delimiter}${process.env.PATH}`

const { buildToolset } = await import("./lib/tools.mjs")
test.after(() => rmSync(dir, { recursive: true, force: true }))
const toolsFor = (names, ctx) => buildToolset(names, ctx).impls
const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "")
const forget = () => rmSync(log, { force: true })

test("only a member's or our bot's review and comments are acted on", () => {
  const out = toolsFor(["get_review"], { prNumber: "7" }).get_review()
  assert.match(out, /member review[\s\S]*member line/)
  assert.doesNotMatch(out, /STRANGER/)
  const issue = toolsFor(["gh_get_issue"], {}).gh_get_issue({ number: 9 })
  assert.match(issue, /the body[\s\S]*owner comment/)
  assert.doesNotMatch(issue, /STRANGER/)
})

test("an issue's title and body are withheld unless its author can write", () => {
  const original = readFileSync(join(dir, "issue.json"), "utf8")
  const read = (login, ctx) => {
    reply("issue.json", { ...JSON.parse(original), author: { login } })
    return toolsFor(["gh_get_issue"], ctx).gh_get_issue({ number: 9 })
  }
  try {
    assert.match(read("writer", {}), /the title[\s\S]*the body/)
    for (const login of ["reader", "stranger", "app/agentproto-bot"]) {
      const out = read(login, { prNumber: "7" })
      assert.doesNotMatch(out, /the title|the body/, login)
      assert.match(out, /withheld[\s\S]*owner comment/, login)
    }
    reply("issue.json", { ...JSON.parse(original), author: { login: "stranger" } })
    const pr = (number) => toolsFor(["gh_get_pr"], { prNumber: "7" }).gh_get_pr({ number })
    assert.match(pr("8"), /withheld/)
    assert.doesNotMatch(pr("8"), /the title|the body/, "a cited PR may come from a fork")
    assert.match(pr("7"), /the body/, "the PR the command runs on")
    // Triage reads the issue that triggered it, whoever opened it; no other one.
    assert.match(read("stranger", { openIssue: "9" }), /the body/)
    assert.doesNotMatch(read("stranger", { openIssue: "8" }), /the body/)
  } finally {
    writeFileSync(join(dir, "issue.json"), original)
  }
})

test("the review bot's own review is acted on, by exact login and account type", () => {
  const out = () => toolsFor(["get_review"], { prNumber: "7" }).get_review()
  const original = readFileSync(join(dir, "reviews.json"), "utf8")
  const only = (login, type) => reply("reviews.json", [review(3, "CONTRIBUTOR", login, "BOT FINDING", type)])
  try {
    for (const login of ["ponytail-coder[bot]", "agentproto-bot[bot]", "github-actions[bot]"]) {
      only(login, "Bot")
      assert.match(out(), /BOT FINDING/, login)
    }
    for (const [login, type] of [["ponytail-coder[bot]", "User"], ["ponytail-coder", "Bot"], ["other[bot]", "Bot"]]) {
      only(login, type)
      assert.doesNotMatch(out(), /BOT FINDING/, `${login} ${type}`)
    }
  } finally {
    writeFileSync(join(dir, "reviews.json"), original)
  }
})

test("a run writes only to the number that triggered it", () => {
  for (const ctx of [{ prNumber: "7" }, { number: "7" }]) {
    const tools = toolsFor(["gh_label", "gh_pr_comment"], ctx)
    forget()
    assert.match(tools.gh_label({ number: "8", add: ["bug"] }), /^\(refused/)
    assert.match(tools.gh_pr_comment({ number: 8, body: "b" }), /^\(refused/)
    assert.match(tools.gh_pr_comment({ number: "--repo=x/y", body: "b" }), /^\(refused/)
    assert.equal(calls(), "")
    assert.match(tools.gh_label({ add: ["bug"] }), /on #7/)
    assert.match(tools.gh_pr_comment({ number: 7, body: "b" }), /on #7/)
  }
  assert.match(toolsFor(["gh_pr_comment"], {}).gh_pr_comment({ number: 8, body: "b" }), /^\(refused/)
})

test("approving needs the caller to allow it", () => {
  forget()
  assert.match(toolsFor(["gh_pr_review"], { prNumber: "7" }).gh_pr_review({ event: "APPROVE", body: "b" }), /^\(refused/)
  assert.equal(calls(), "")
  toolsFor(["gh_pr_review"], { prNumber: "7" }).gh_pr_review({ event: "COMMENT", body: "b" })
  toolsFor(["gh_pr_review"], { prNumber: "7", allowApprove: true }).gh_pr_review({ event: "APPROVE", body: "b" })
  assert.match(calls(), /pr review 7 --comment[\s\S]*pr review 7 --approve/)
  const source = name => readFileSync(new URL(name, import.meta.url), "utf8")
  assert.match(source("review-pr.mjs"), /allowApprove: true/)
  for (const name of ["agent-command.mjs", "apply-review.mjs", "discussion.mjs", "triage-issue.mjs"]) {
    assert.doesNotMatch(source(name), /allowApprove/, name)
  }
})

test("a wiki that cannot be cloned does not hand the token to the model", () => {
  process.env.GITHUB_REPOSITORY = "o/r"
  process.env.GH_TOKEN = "FAKE_TOKEN"
  writeFileSync(join(dir, "git"), "#!/bin/sh\nexit 128\n", { mode: 0o755 })
  try {
    const out = toolsFor(["gh_wiki"], {}).gh_wiki({ action: "list" })
    assert.match(out, /could not clone/)
    assert.doesNotMatch(out, /FAKE_TOKEN/)
  } finally {
    rmSync(join(dir, "git"))
    delete process.env.GH_TOKEN
    delete process.env.GITHUB_REPOSITORY
  }
})

test("the dispatcher does not run without its pinned paths", () => {
  const run = env =>
    spawnSync(process.execPath, [new URL("agent-command.mjs", import.meta.url).pathname], {
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "fake", COMMENT_BODY: "/help", PR_NUMBER: "7", ...env },
    })
  const open = run({})
  assert.equal(open.status, 1, open.stdout)
  assert.match(open.stderr, /AGENTFLOW_PINNED_PATHS is required/)
  assert.equal(run({ AGENTFLOW_PINNED_PATHS: ".github scripts" }).status, 0)
})
