// End-to-end run of ci.yml's "Agentic review" gate: the build verdict step, the
// decision step, the step that posts the commit statuses, then whether the job
// itself goes red, each behind its own `if:`, against a fake `gh`. The statuses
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
  const inlineIf = lines.find((l) => /^        if: (?!\|)/.test(l))
  const ifExpr = inlineIf ? inlineIf.slice('        if: '.length) : block('if').join('\n')
  return { script: block('run').join('\n'), env, ifExpr }
}

/**
 * Evaluate a step's `if:` the way the runner does, for the subset these steps
 * use: context paths, string literals, ==, !=, &&, ||. Unknown context is ''.
 */
function runs(name, ctx) {
  const { ifExpr } = step(name)
  if (ifExpr.trim() === '') return true
  const js = ifExpr.replace(/'[^']*'|[a-z][\w-]*(?:\.[\w-]+)+/g, (tok) =>
    tok.startsWith("'") ? tok : JSON.stringify(ctx[tok] ?? ''))
  assert.match(js, /^(?:'[^']*'|"[^"]*"|==|!=|&&|\|\||[()\s])+$/, `unsupported if: ${ifExpr}`)
  return Boolean(new Function(`return (${js})`)())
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
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') }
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

const GREEN = { aggregate: 'success', build: 'success', typecheck: 'success', test: 'success', storage: 'success' }
const RED = { ...GREEN, aggregate: 'failure', test: 'failure' }
/** Run 51224950274: the build was cancelled, so the pieces behind it skipped and the aggregate went red. */
const CANCELLED = { aggregate: 'failure', build: 'cancelled', typecheck: 'skipped', test: 'skipped', storage: 'skipped' }
const SKIPPED = { aggregate: 'skipped', build: 'skipped', typecheck: 'skipped', test: 'skipped', storage: 'skipped' }
const RUN = 1000

/**
 * The steps in order; returns the state posted for "Agentic review" (undefined
 * when none is), the commit it was posted on, and whether the job goes red.
 * `prior` is the "Agentic review" status already on the commit, if any.
 */
function gateAndPost(t, { build = GREEN, reviewerOutcome = 'success', verifyPosted = 'true', verifyApiError = '', verifyMoved = 'false', changesetCasOutcome = '', decision = 'APPROVED', bypass = 'false', built = BUILT, reviewed = BUILT, finalHead = reviewed, prior, attempt = 1 }) {
  const ctx = {
    'secrets.GITHUB_TOKEN': 'x',
    'github.event.pull_request.number': '42',
    'github.repository': 'o/r',
    'github.server_url': 'https://github.com',
    'github.run_id': String(RUN),
    'github.run_attempt': String(attempt),
    'vars.AGENTIC_REVIEW_BLOCKING': 'true',
    'github.event.pull_request.head.sha': built,
    'needs.build-and-test.result': build.aggregate,
    'needs.build.result': build.build,
    'needs.typecheck.result': build.typecheck,
    'needs.test.result': build.test,
    'needs.storage-postgres.result': build.storage,
    'needs.pr-review.outputs.bypass__skip': bypass,
    // A bypassed run has no reviewer and verifies nothing.
    'needs.pr-review.outputs.reviewer__outcome': bypass === 'true' ? '' : reviewerOutcome,
    'needs.pr-review.outputs.headsha__sha': reviewed,
    'steps.verify.outputs.posted': bypass === 'true' ? '' : verifyPosted,
    'steps.verify.outputs.api_error': verifyApiError,
    'steps.verify.outputs.external_move': bypass === 'true' ? '' : verifyMoved,
    'steps.changeset.outputs.cas_outcome': changesetCasOutcome,
    'steps.finalhead.outputs.sha': finalHead,
  }
  const runStep = (name, id, fakeGh) => {
    if (!runs(name, ctx)) return undefined
    const r = run(t, name, ctx, fakeGh)
    for (const [k, v] of Object.entries(r.outputs)) ctx[`steps.${id}.outputs.${k}`] = v
    return r
  }
  const verdict = runStep('Build + test verdict', 'buildwait', 'process.exit(1)')
  if (verdict) assert.equal(verdict.status, 0, verdict.log)
  const gate = runStep('Resolve review decision + blocking config', 'gate', `process.stdout.write(${JSON.stringify(decision)} + '\\n')`)
  assert.equal(gate.status, 0, gate.log)
  const statuses = [{ context: 'Changeset present?', state: 'success', target_url: 'https://github.com/o/r/actions/runs/9999' }]
  if (prior) statuses.push({ context: 'Agentic review', state: prior.state, target_url: prior.url ?? `https://github.com/o/r/actions/runs/${prior.run}` })
  const post = runStep('Post explicit statuses on PR HEAD', 'post', `
const a = process.argv.slice(2)
if (!a.includes('-f')) {
  if (/\\/commits\\/[0-9a-f]{40}\\/status\\?/.test(a[1])) process.stdout.write(${JSON.stringify(JSON.stringify({ statuses }))})
  process.exit(0)
}
if (!/^state=(error|failure|pending|success)$/.test(a.find((x) => x.startsWith('state=')) || '')) {
  process.stderr.write('{"message":"Validation Failed","errors":"Validation failed: State is not included in the list","status":"422"}')
  process.exit(1)
}
process.stdout.write('{}')`)
  const review = post.ghCalls.find((c) => c.includes('context=Agentic review'))
  const failure = runStep('Fail the job when the review gate is red', 'fail', 'process.exit(1)')
  return {
    gate,
    post,
    state: review?.find((x) => x.startsWith('state='))?.slice(6),
    sha: review?.find((x) => x.includes('/statuses/'))?.split('/statuses/')[1],
    description: review?.find((x) => x.startsWith('description='))?.slice(12),
    jobRed: post.status !== 0 || Boolean(failure?.status),
    failureLog: failure?.log,
    buildOk: ctx['steps.buildwait.outputs.build_ok'],
  }
}

test('a red build with an approving review posts failure, not neutral', (t) => {
  const r = gateAndPost(t, { build: RED })
  assert.ok(VALID.has(r.state), `posted state "${r.state}"`)
  assert.equal(r.state, 'failure')
  assert.equal(r.post.status, 0, r.post.log)
})

test('a head moved outside the job posts pending on the old commit', (t) => {
  const r = gateAndPost(t, { verifyPosted: 'false', verifyMoved: 'true' })
  assert.equal(r.state, 'pending')
  assert.equal(r.post.status, 0, r.post.log)
})

test('green build and approval post success; changes requested post failure', (t) => {
  assert.equal(gateAndPost(t, {}).state, 'success')
  const r = gateAndPost(t, { decision: 'CHANGES_REQUESTED' })
  assert.equal(r.state, 'failure')
  assert.match(r.failureLog, /Review requested changes in blocking mode/)
})

test('verification reports zero GitHub reviews using the checked commit', (t) => {
  const verify = run(t, 'Verify review was posted', {
    'github.repository': 'o/r',
    'github.event.pull_request.number': '42',
    'steps.finalhead.outputs.sha': BUILT,
  }, `process.stdout.write(process.argv[2] === 'pr' ? ${JSON.stringify(BUILT)} + '\\n' : '[]\\n')`)
  assert.equal(verify.status, 1, verify.log)
  assert.equal(verify.outputs.posted, 'false')
  assert.match(verify.log, new RegExp(`GitHub returned no review for commit ${BUILT} on PR #42`))
})

test('the gate reports reviewer failures, missing reviews and API failures accurately', (t) => {
  for (const [options, reason] of [
    [{ reviewerOutcome: 'failure' }, /Reviewer did not report success/],
    [{}, /No GitHub review verified for the reviewed commit/],
    [{ verifyApiError: 'true' }, /GitHub API could not verify review publication/],
  ]) {
    const r = gateAndPost(t, { ...options, verifyPosted: 'false', decision: 'REVIEW_REQUIRED' })
    assert.equal(r.state, 'failure')
    assert.match(r.description, reason)
    assert.match(r.failureLog, reason)
  }
})

test('a rejected push is reported alongside a review verification failure', (t) => {
  const r = gateAndPost(t, {
    changesetCasOutcome: 'rejected_other',
    verifyPosted: 'false',
    decision: 'REVIEW_REQUIRED',
  })
  assert.equal(r.state, 'failure')
  const reasons = /GitHub rejected the commit push\. No GitHub review verified for the reviewed commit/
  assert.match(r.description, reasons)
  assert.match(r.failureLog, reasons)
  assert.ok(r.description.length <= 140, r.description)
})

// PR #3704, run 51193316560: built a7c362544, overtaken by a push while the
// reviewer job was queued, so it reviewed (and stamped) 0d8b95c84.
test('a red build of an older commit is not posted on the new head', (t) => {
  const r = gateAndPost(t, { build: RED, reviewed: NEW_HEAD })
  assert.equal(r.state, undefined)
  assert.equal(r.post.status, 0, r.post.log)
  assert.match(r.post.log, /not posting 'Agentic review'/)
  // The run stays red for the commit it did build.
  assert.equal(r.gate.outputs.status, 'failure')
})

test('nor is a green build, a bypass, or a push made on top of the unbuilt head', (t) => {
  assert.equal(gateAndPost(t, { reviewed: NEW_HEAD }).state, undefined)
  assert.equal(gateAndPost(t, { bypass: 'true', reviewed: NEW_HEAD }).state, undefined)
  assert.equal(gateAndPost(t, { reviewed: NEW_HEAD, finalHead: OWN_PUSH }).state, undefined)
})

test("the changeset rule is still evaluated on a head this run did not build", (t) => {
  // A commit that exists in this checkout, so the mirror branch really runs.
  // Its answer depends on the branch under test: only assert that it was asked.
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim()
  const r = gateAndPost(t, { build: RED, reviewed: head })
  assert.equal(r.state, undefined)
  assert.match(r.post.log, /Changeset present\? \(exit \d\)/)
})

test('an unknown built or reviewed commit posts nothing', (t) => {
  assert.equal(gateAndPost(t, { built: '' }).state, undefined)
  assert.equal(gateAndPost(t, { built: '', reviewed: '', finalHead: NEW_HEAD }).state, undefined)
})

test("this job's own push on top of the built commit still gets the status", (t) => {
  const r = gateAndPost(t, { finalHead: OWN_PUSH })
  assert.equal(r.state, 'success')
  assert.equal(r.sha, OWN_PUSH)
  const red = gateAndPost(t, { build: RED })
  assert.equal(red.state, 'failure')
  assert.equal(red.sha, BUILT)
})

test('the job goes red exactly when the posted status is failure', (t) => {
  assert.equal(gateAndPost(t, { build: RED }).jobRed, true)
  assert.equal(gateAndPost(t, { decision: 'CHANGES_REQUESTED' }).jobRed, true)
  assert.equal(gateAndPost(t, {}).jobRed, false)
  assert.equal(gateAndPost(t, { build: CANCELLED }).jobRed, false)
})

// PR #3729, run 51224950274: marked ready 20 s after a push, so run 51225005036
// cancelled its build for the same head, and the aggregate read "red".
test('a cancelled build posts pending, neither failure nor success', (t) => {
  const r = gateAndPost(t, { build: CANCELLED })
  assert.equal(r.state, 'pending')
  assert.equal(r.sha, BUILT)
  assert.match(r.description, /cancelled/)
  assert.ok(r.description.length <= 140, r.description)
  // The changeset commit is still withheld.
  assert.equal(r.buildOk, 'false')
})

test('one cancelled shard, or a cancelled aggregate, is a cancelled build', (t) => {
  assert.equal(gateAndPost(t, { build: { ...GREEN, aggregate: 'failure', test: 'cancelled' } }).state, 'pending')
  assert.equal(gateAndPost(t, { build: { ...GREEN, aggregate: 'cancelled' } }).state, 'pending')
  assert.equal(gateAndPost(t, { build: CANCELLED, bypass: 'true' }).state, 'pending')
})

test('a piece that really failed stays red even if others, or the aggregate, were cancelled', (t) => {
  for (const build of [
    { ...GREEN, aggregate: 'failure', typecheck: 'cancelled', test: 'failure' },
    { ...GREEN, aggregate: 'failure', typecheck: 'failure', test: 'cancelled', storage: 'cancelled' },
    // Run 47458103222: a shard failed, then the aggregate itself was cancelled.
    { ...GREEN, aggregate: 'cancelled', test: 'failure' },
    // No piece explains it: not a cancellation, so red.
    { ...GREEN, aggregate: 'failure' },
    { ...GREEN, aggregate: '' },
  ]) {
    const r = gateAndPost(t, { build })
    assert.equal(r.state, 'failure', JSON.stringify(build))
    assert.equal(r.jobRed, true)
  }
})

test('changes requested stay a failure on a cancelled build', (t) => {
  assert.equal(gateAndPost(t, { build: CANCELLED, decision: 'CHANGES_REQUESTED' }).state, 'failure')
})

test('a cancelled build that reviewed a newer head marks the commit it was building, not that head', (t) => {
  const r = gateAndPost(t, { build: CANCELLED, reviewed: NEW_HEAD })
  assert.equal(r.state, 'pending')
  assert.equal(r.sha, BUILT)
})

// Run 49475195021: "Build packages" failed, the review was bypassed, and
// "Agentic review" was posted green.
test('a bypassed review does not hide a red build', (t) => {
  const r = gateAndPost(t, { build: RED, bypass: 'true' })
  assert.equal(r.state, 'failure')
  assert.match(r.description, /Build \+ test is red/)
  assert.equal(r.jobRed, true)
})

test('a bypassed review passes on a green build and on a skipped one', (t) => {
  assert.equal(gateAndPost(t, { bypass: 'true' }).state, 'success')
  assert.equal(gateAndPost(t, { build: SKIPPED, bypass: 'true' }).state, 'success')
  assert.equal(gateAndPost(t, { build: SKIPPED }).state, 'success')
})

test('a cancelled run never replaces a verdict already on the commit', (t) => {
  for (const run of [RUN - 1, RUN + 1]) {
    const green = gateAndPost(t, { build: CANCELLED, prior: { state: 'success', run } })
    assert.equal(green.state, undefined)
    assert.equal(green.jobRed, false)
    const red = gateAndPost(t, { build: CANCELLED, prior: { state: 'failure', run } })
    assert.equal(red.state, undefined)
    assert.equal(red.jobRed, true)
    assert.match(red.failureLog, new RegExp(`Run ${run} already posted Agentic review = failure`))
  }
  // Neither an earlier pending nor a status no CI run posted is a verdict.
  assert.equal(gateAndPost(t, { build: CANCELLED, prior: { state: 'pending', run: RUN + 1 } }).state, 'pending')
  assert.equal(gateAndPost(t, { build: CANCELLED, prior: { state: 'success', url: 'https://example.com' } }).state, 'pending')
})

test('an older run ending late does not replace the verdict of a newer one', (t) => {
  const late = gateAndPost(t, { build: RED, prior: { state: 'success', run: RUN + 1 } })
  assert.equal(late.state, undefined)
  assert.equal(late.jobRed, false)
  const lateGreen = gateAndPost(t, { prior: { state: 'failure', run: RUN + 1 } })
  assert.equal(lateGreen.state, undefined)
  assert.equal(lateGreen.jobRed, true)
  // A newer run replaces an older verdict, and so does a manual re-run.
  assert.equal(gateAndPost(t, { build: RED, prior: { state: 'success', run: RUN - 1 } }).state, 'failure')
  assert.equal(gateAndPost(t, { prior: { state: 'pending', run: RUN + 1 } }).state, 'success')
  assert.equal(gateAndPost(t, { prior: { state: 'failure', run: RUN + 1 }, attempt: 2 }).state, 'success')
})
