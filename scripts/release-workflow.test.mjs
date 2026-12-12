// Guards the npm credential boundary of .github/workflows/release.yml.
//
// With npm trusted publishing an OIDC token IS the publish credential, so
// `id-token: write` must sit on the publish job only, and that job must run
// no LLM agent (release notes and docs check run models with shell access).
// The npm token, while it exists, must not reach any other job either.
//
// RELEASE_WORKFLOW=<path> runs these against another copy of the file (used to
// show they fail on the workflow before the split).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const wf = readFileSync(process.env.RELEASE_WORKFLOW || new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')

/** Top-level text (before `jobs:`) and each job's block, keyed by job id. */
function split(text) {
  const lines = text.split('\n')
  const jobsAt = lines.findIndex((l) => l === 'jobs:')
  const top = lines.slice(0, jobsAt).join('\n')
  const jobs = {}
  let current = null
  for (const line of lines.slice(jobsAt + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (m) {
      current = m[1]
      jobs[current] = []
      continue
    }
    if (current) jobs[current].push(line)
  }
  return { top, jobs: Object.fromEntries(Object.entries(jobs).map(([k, v]) => [k, v.join('\n')])) }
}

const { top, jobs } = split(wf)
const uncommented = (text) => text.replace(/^\s*#.*$/gm, '')
// A job holds id-token when it grants it itself, or when the workflow grants
// it and the job has no `permissions:` block of its own (it inherits).
const topGrants = /id-token:\s*write/.test(uncommented(top))
const withIdToken = Object.keys(jobs).filter(
  (id) => /^\s+id-token:\s*write/m.test(uncommented(jobs[id])) || (topGrants && !/^ {4}permissions:/m.test(jobs[id])),
)
const LLM_MARKERS = [
  'release-notes.mjs',
  'docs-check.mjs',
  'claude-cloud-ci.mjs',
  'OPENCODE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CLOUD_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'opencode-ai',
  '@anthropic-ai/claude-code',
]

test('no workflow-level id-token permission', () => {
  assert.equal(topGrants, false)
})

test('exactly one job holds id-token: write, and it is the job that publishes', () => {
  assert.equal(withIdToken.length, 1, `jobs with id-token: ${withIdToken.join(', ') || 'none'}`)
  assert.match(jobs[withIdToken[0]], /scripts\/publish-with-retry\.mjs/)
})

test('the job holding id-token runs no LLM agent', () => {
  const job = jobs[withIdToken[0]] ?? ''
  for (const marker of LLM_MARKERS) assert.ok(!job.includes(marker), `publish job references ${marker}`)
})

test('NPM_TOKEN is read only by the publish job, and only in token mode', () => {
  const readers = Object.keys(jobs).filter((id) => jobs[id].includes('secrets.NPM_TOKEN'))
  assert.deepEqual(readers, withIdToken)
  for (const line of wf.split('\n').filter((l) => l.includes('secrets.NPM_TOKEN'))) {
    assert.match(line, /NPM_PUBLISH_MODE \|\| 'token'\) == 'token' && secrets\.NPM_TOKEN/, line.trim())
  }
})

test('the publish job runs on a GitHub-hosted runner (npm OIDC and provenance refuse self-hosted)', () => {
  assert.match(jobs[withIdToken[0]] ?? '', /^ {4}runs-on: ubuntu-latest$/m)
})

test('the publish job is bound to the npm-publish environment in oidc/stage mode', () => {
  assert.match(jobs[withIdToken[0]] ?? '', /^ {4}environment: \$\{\{ \(vars\.NPM_PUBLISH_MODE == 'oidc' \|\| vars\.NPM_PUBLISH_MODE == 'stage'\) && 'npm-publish' \|\| '' \}\}$/m)
})

test('the publish job checks the OIDC setup before publishing and npm after it', () => {
  const job = jobs[withIdToken[0]] ?? ''
  const oidc = job.indexOf('scripts/check-npm-oidc.mjs')
  const publish = job.indexOf('scripts/publish-with-retry.mjs')
  const after = job.indexOf('scripts/check-npm-published.mjs')
  assert.ok(oidc > 0 && oidc < publish, 'check-npm-oidc.mjs runs before the publish')
  assert.ok(after > publish, 'check-npm-published.mjs runs after the publish')
})

test('in oidc mode a never-published name is left out of the publish instead of failing the run', () => {
  const job = jobs[withIdToken[0]] ?? ''
  assert.match(job, /check-npm-oidc\.mjs --packages-file "\$PENDING_FILE" --exclude-new-names --excluded-file "\$EXCLUDED_FILE"/)
  const mark = job.indexOf('check-npm-oidc.mjs --mark-private "$EXCLUDED_FILE"')
  assert.ok(mark > job.indexOf('node scripts/check-bundle-externals.mjs'), 'marked private only after the bundle check')
  assert.ok(mark > 0 && mark < job.indexOf('node scripts/publish-with-retry.mjs'), 'marked private before the publish')
  const publishStep = job.slice(job.indexOf('- name: Publish\n'))
  assert.match(publishStep, /if: \$\{\{ steps\.unpublished\.outputs\.pending == 'true' && steps\.oidc\.outputs\.pending != 'false' \}\}/)
})

test('the release notes and docs check still run, in a job without npm credentials', () => {
  const runners = Object.keys(jobs).filter((id) => jobs[id].includes('scripts/release-notes.mjs'))
  assert.equal(runners.length, 1)
  assert.ok(!withIdToken.includes(runners[0]))
  assert.ok(jobs[runners[0]].includes('scripts/docs-check.mjs'))
})
