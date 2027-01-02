import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { priorBuildState, waitForPriorBuild } from './prior-build-status.mjs'

let id = 0
const run = (name, status, conclusion = null) => ({ id: ++id, name, status, conclusion })
const done = (name, conclusion = 'success') => run(name, 'completed', conclusion)

test('no build check run on the commit is "none"', () => {
  assert.equal(priorBuildState([]), 'none')
  assert.equal(priorBuildState([done('Hygiene checks'), done('Agentic review')]), 'none')
})

test('a completed aggregate decides, whatever else is there', () => {
  assert.equal(priorBuildState([done('Tests (1/5)'), done('Build + test')]), 'success')
  assert.equal(priorBuildState([done('Tests (1/5)', 'failure'), done('Build + test', 'failure')]), 'failure')
})

test('a piece still running is "in_progress": the guard waits instead of rebuilding', () => {
  assert.equal(priorBuildState([done('Type-check + repo gates'), run('Tests (5/5)', 'in_progress'), run('Build + test', 'queued')]), 'in_progress')
  assert.equal(priorBuildState([run('Tests (2/5)', 'queued')]), 'in_progress')
})

test('the shared build job is a piece: while it runs, the build is in flight, and its failure is a failure', () => {
  assert.equal(priorBuildState([run('Build packages', 'in_progress')]), 'in_progress')
  assert.equal(priorBuildState([done('Build packages', 'failure'), done('Tests (1/5)', 'skipped')]), 'failure')
})

test('all pieces done but no aggregate yet: green pieces wait, a red piece is a failure', () => {
  const pieces = ['Type-check + repo gates', 'Tests (1/5)', 'Tests (2/5)', 'Storage contract (Postgres)']
  assert.equal(priorBuildState(pieces.map((n) => done(n))), 'in_progress')
  assert.equal(priorBuildState([...pieces.map((n) => done(n)), done('Tests (3/5)', 'failure')]), 'failure')
})

test('only the latest attempt of each check run counts (re-runs)', () => {
  const first = done('Build + test', 'failure')
  const rerun = done('Build + test', 'success')
  assert.equal(priorBuildState([rerun, first]), 'success')
  const oldRed = done('Tests (4/5)', 'failure')
  const newRunning = run('Tests (4/5)', 'in_progress')
  assert.equal(priorBuildState([oldRed, newRunning]), 'in_progress')
})

test('the increment guard waits for the in-flight build through this script', () => {
  const wf = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const guard = wf.split('\n  increment-guard:\n')[1].split('\n  typecheck:\n')[0]
  assert.match(guard, /node scripts\/prior-build-status\.mjs --sha "\$BEFORE_SHA" --wait-seconds \d+/)
  // The job timeout must outlast the wait.
  const timeout = Number(guard.match(/\n    timeout-minutes: (\d+)\n/)[1])
  const wait = Number(guard.match(/--wait-seconds (\d+)/)[1])
  assert.ok(timeout * 60 > wait + 120, `timeout-minutes ${timeout} must outlast --wait-seconds ${wait}`)
})

function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => { t += ms } }
}

test('waits while the prior build runs, then returns its conclusion', async () => {
  const states = [[run('Tests (5/5)', 'in_progress')], [run('Tests (5/5)', 'in_progress')], [done('Tests (5/5)'), done('Build + test')]]
  let calls = 0
  const c = clock()
  const result = await waitForPriorBuild({ fetchRuns: async () => states[calls++], waitSeconds: 900, pollSeconds: 20, ...c })
  assert.equal(result, 'success')
  assert.equal(calls, 3)
})

test('gives up with "in_progress" when the wait runs out', async () => {
  const c = clock()
  const result = await waitForPriorBuild({ fetchRuns: async () => [run('Build + test', 'queued')], waitSeconds: 60, pollSeconds: 20, ...c })
  assert.equal(result, 'in_progress')
})

test('API trouble ends in "unknown", never in a skip', async () => {
  const c = clock()
  const fail = async () => { throw new Error('boom') }
  assert.equal(await waitForPriorBuild({ fetchRuns: fail, waitSeconds: 900, pollSeconds: 20, ...c }), 'unknown')
  assert.equal(await waitForPriorBuild({ fetchRuns: fail, waitSeconds: 0, pollSeconds: 20, ...clock() }), 'unknown')
})

test('marking a draft ready reuses the head\'s green build, and only a green one', () => {
  const wf = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const guard = wf.split('\n  increment-guard:\n')[1].split('\n  typecheck:\n')[0]
  assert.match(guard, /if \[ "\$EVENT_ACTION" = "ready_for_review" \]; then\n\s+BEFORE_SHA="\$HEAD_SHA"/)
  assert.match(guard, /--sha "\$BEFORE_SHA" --wait-seconds 900\)" = "success" \]; then[\s\S]{0,200}skip=true/)
})
