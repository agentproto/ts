// End-to-end run of ci.yml's "Agentic review" gate: the decision step, then
// the step that posts the commit statuses, against a fake `gh`. The statuses
// API only accepts error|failure|pending|success; `neutral` (a check-run
// conclusion) used to reach it and fail with 422 on every red build.
// The status is only posted on a commit this run built, or on this job's own
// push on top of it: a run overtaken by a push reviews the new head but built
// the old one.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wf = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
const BUILT = 'a'.repeat(40)
const NEW_HEAD = 'b'.repeat(40)
const OWN_PUSH = 'c'.repeat(40)
const VALID = new Set(['error', 'failure', 'pending', 'success'])

/** One step of ci.yml: its `run: |` script and its `env:` map, both raw. */
function step(name) {
  const start = wf.indexOf(`      - name: ${name}\n`)
  assert.ok(start >= 0, `step "${name}" not found`)
  const rest = wf.slice(start + 1)
  const end = rest.search(/\n      - (name|uses):|\n  [a-z][\w-]*:\n/)
  const lines = rest.slice(0, end).split('\n')
  const block = (key) => {
    const at = lines.findIndex((l) => l === `        ${key}:` || l === `        ${key}: |`)
    if (at < 0) return []
    const out = []
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== '' && !line.startsWith('          ')) break
      out.push(line.slice(10))
    }
    return out
  }
  const env = {}
  for (const line of block('env')) {
    const m = line.match(/^([A-Z_]+): (.*)$/)
    if (m) env[m[1]] = m[2]
  }
  return { script: block('run').join('\n'), env, ifExpr: lines.slice(0, 6).join('\n') }
}

/** Replace every `${{ expr }}` with ctx[expr] (empty when unknown), like the runner. */
const render = (text, ctx) => text.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => ctx[expr] ?? '')

function run(t, name, ctx, fakeGh) {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = path.join(dir, 'bin')
  mkdirSync(bin)
  const calls = path.join(dir, 'gh-calls.jsonl')
  writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n')
${fakeGh}
`)
  chmodSync(path.join(bin, 'gh'), 0o755)
  const out = path.join(dir, 'github-output')
  writeFileSync(out, '')
  const s = step(name)
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: out }
  for (const [k, v] of Object.entries(s.env)) env[k] = render(v, ctx)
  const res = spawnSync('bash', ['-e', '-c', render(s.script, ctx)], { cwd: repoRoot, encoding: 'utf8', env })
  const outputs = Object.fromEntries(
    readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  let ghCalls = []
  try {
    ghCalls = readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {}
  return { status: res.status, log: `${res.stdout}${res.stderr}`, outputs, ghCalls }
}

/**
 * Decision step, then status step; returns the state posted for "Agentic
 * review" (undefined when none is) and the commit it was posted on.
 */
function gateAndPost(t, { buildOk, verifyPosted = 'true', verifyMoved = 'false', decision = 'APPROVED', bypass = 'false', built = BUILT, reviewed = BUILT, finalHead = reviewed }) {
  const ctx = {
    'secrets.GITHUB_TOKEN': 'x',
    'github.event.pull_request.number': '42',
    'github.repository': 'o/r',
    'github.server_url': 'https://github.com',
    'github.run_id': '1',
    'vars.AGENTIC_REVIEW_BLOCKING': 'true',
    'github.event.pull_request.head.sha': built,
    'needs.pr-review.outputs.bypass__skip': bypass,
    'needs.pr-review.outputs.reviewer__outcome': 'success',
    'needs.pr-review.outputs.headsha__sha': reviewed,
    'steps.verify.outputs.posted': verifyPosted,
    'steps.verify.outputs.external_move': verifyMoved,
    'steps.buildwait.outputs.build_ok': buildOk,
    'steps.finalhead.outputs.sha': finalHead,
  }
  const gate = run(t, 'Resolve review decision + blocking config', ctx, `process.stdout.write(${JSON.stringify(decision)} + '\\n')`)
  assert.equal(gate.status, 0, gate.log)
  for (const [k, v] of Object.entries(gate.outputs)) ctx[`steps.gate.outputs.${k}`] = v
  const post = run(t, 'Post explicit statuses on PR HEAD', ctx, `
const a = process.argv.slice(2)
const state = a[a.indexOf('-f', a.findIndex((x) => x.startsWith('context=Agentic'))) + 1] || ''
if (!/^state=(error|failure|pending|success)$/.test(a.find((x) => x.startsWith('state=')) || '')) {
  process.stderr.write('{"message":"Validation Failed","errors":"Validation failed: State is not included in the list","status":"422"}')
  process.exit(1)
}
process.stdout.write('{}')`)
  const review = post.ghCalls.find((c) => c.includes('context=Agentic review'))
  return {
    gate,
    post,
    state: review?.find((x) => x.startsWith('state='))?.slice(6),
    sha: review?.find((x) => x.includes('/statuses/'))?.split('/statuses/')[1],
  }
}

test('a red build with an approving review posts failure, not neutral', (t) => {
  const r = gateAndPost(t, { buildOk: 'false' })
  assert.ok(VALID.has(r.state), `posted state "${r.state}"`)
  assert.equal(r.state, 'failure')
  assert.equal(r.post.status, 0, r.post.log)
})

test('a head moved outside the job posts pending on the old commit', (t) => {
  const r = gateAndPost(t, { buildOk: 'true', verifyPosted: 'false', verifyMoved: 'true' })
  assert.equal(r.state, 'pending')
  assert.equal(r.post.status, 0, r.post.log)
})

test('green build and approval post success; changes requested post failure', (t) => {
  assert.equal(gateAndPost(t, { buildOk: 'true' }).state, 'success')
  assert.equal(gateAndPost(t, { buildOk: 'true', decision: 'CHANGES_REQUESTED' }).state, 'failure')
})

// PR #3704, run 51193316560: built a7c362544, overtaken by a push while the
// reviewer job was queued, so it reviewed (and stamped) 0d8b95c84.
test('a red build of an older commit is not posted on the new head', (t) => {
  const r = gateAndPost(t, { buildOk: 'false', reviewed: NEW_HEAD })
  assert.equal(r.state, undefined)
  assert.equal(r.post.status, 0, r.post.log)
  assert.match(r.post.log, /not posting 'Agentic review'/)
  // The run stays red for the commit it did build.
  assert.equal(r.gate.outputs.status, 'failure')
})

test('nor is a green build, a bypass, or a push made on top of the unbuilt head', (t) => {
  assert.equal(gateAndPost(t, { buildOk: 'true', reviewed: NEW_HEAD }).state, undefined)
  assert.equal(gateAndPost(t, { buildOk: '', bypass: 'true', reviewed: NEW_HEAD }).state, undefined)
  assert.equal(gateAndPost(t, { buildOk: 'true', reviewed: NEW_HEAD, finalHead: OWN_PUSH }).state, undefined)
})

test("the changeset rule is still evaluated on a head this run did not build", (t) => {
  // A commit that exists in this checkout, so the mirror branch really runs.
  // Its answer depends on the branch under test: only assert that it was asked.
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim()
  const r = gateAndPost(t, { buildOk: 'false', reviewed: head })
  assert.equal(r.state, undefined)
  assert.match(r.post.log, /Changeset present\? \(exit \d\)/)
})

test('an unknown built or reviewed commit posts nothing', (t) => {
  assert.equal(gateAndPost(t, { buildOk: 'true', built: '' }).state, undefined)
  assert.equal(gateAndPost(t, { buildOk: 'true', built: '', reviewed: '', finalHead: NEW_HEAD }).state, undefined)
})

test("this job's own push on top of the built commit still gets the status", (t) => {
  const r = gateAndPost(t, { buildOk: 'true', finalHead: OWN_PUSH })
  assert.equal(r.state, 'success')
  assert.equal(r.sha, OWN_PUSH)
  const red = gateAndPost(t, { buildOk: 'false' })
  assert.equal(red.state, 'failure')
  assert.equal(red.sha, BUILT)
})

test('the job goes red exactly when the posted status is failure', () => {
  const gate = step('Gate — fail run if blocking changes requested')
  assert.match(gate.ifExpr, /steps\.gate\.outputs\.status == 'failure'/)
})
