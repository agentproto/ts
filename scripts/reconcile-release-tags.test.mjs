import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BOT_EMAIL, BOT_NAME, ensureLocalTag, envCount, findLive, reconcile, trySh } from './reconcile-release-tags.mjs'

const noSleep = async () => {}
const quiet = () => {}

/** A git repo with one commit and no user identity, plus a bare `origin`. */
function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'reconcile-tags-'))
  const repo = join(root, 'repo')
  const origin = join(root, 'origin.git')
  // An empty HOME and no system config: no identity from the machine running the test.
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'none') }
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete env[k]
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  execFileSync('git', ['init', '-q', '--bare', origin], { env })
  execFileSync('git', ['init', '-q', repo], { env })
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git('add', 'a.txt')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  git('remote', 'add', 'origin', origin)
  // No identity guessed from the hostname either (macOS does that): git then
  // refuses to tag the way the CI runner did ("empty ident name").
  git('config', 'user.useConfigOnly', 'true')
  const run = (cmd) => trySh(cmd, { cwd: repo, env })
  return { root, repo, origin, env, git, run, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('ensureLocalTag creates the annotated tag with the bot identity when git has none', (t) => {
  const r = tempRepo()
  t.after(r.cleanup)
  // The bug: a plain `git tag -a` fails here, and the old script ignored it.
  assert.equal(r.run('git tag -a "x@1.0.0" -m x HEAD').ok, false)

  const res = ensureLocalTag('@scope/pkg@1.2.3', r.run)
  assert.deepEqual(res, { ok: true, created: true })
  const tagger = r.git('for-each-ref', '--format=%(taggername) %(taggeremail)', 'refs/tags/@scope/pkg@1.2.3').trim()
  assert.equal(tagger, `${BOT_NAME} <${BOT_EMAIL}>`)
})

test('ensureLocalTag keeps a configured identity', (t) => {
  const r = tempRepo()
  t.after(r.cleanup)
  r.git('config', 'user.name', 'Release Bot')
  r.git('config', 'user.email', 'release@example.com')
  assert.deepEqual(ensureLocalTag('pkg@1.0.0', r.run), { ok: true, created: true })
  assert.equal(r.git('for-each-ref', '--format=%(taggername)', 'refs/tags/pkg@1.0.0').trim(), 'Release Bot')
})

test('ensureLocalTag reuses a tag changeset publish already created', (t) => {
  const r = tempRepo()
  t.after(r.cleanup)
  r.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'tag', '-a', 'pkg@1.0.0', '-m', 'pkg@1.0.0')
  assert.deepEqual(ensureLocalTag('pkg@1.0.0', r.run), { ok: true, created: false })
})

test('ensureLocalTag returns git\'s own error when the tag cannot be created', () => {
  const run = (cmd) => (cmd.includes(' tag -a ') ? { ok: false, out: 'fatal: Failed to resolve \'HEAD\' as a valid ref.\n' } : { ok: !cmd.includes('rev-parse'), out: '' })
  assert.deepEqual(ensureLocalTag('pkg@1.0.0', run), { ok: false, created: false, error: "fatal: Failed to resolve 'HEAD' as a valid ref." })
})

test('reconcile pushes the tag to origin with no identity configured, and is idempotent', async (t) => {
  const r = tempRepo()
  t.after(r.cleanup)
  const calls = []
  const run = (cmd) => {
    calls.push(cmd)
    if (cmd.startsWith('gh ')) return { ok: true, out: '' } // release already exists
    return r.run(cmd)
  }
  const pkgs = [{ dir: 'packages/pkg', name: '@scope/pkg', version: '1.2.3' }]
  const opts = { run, stateOf: async () => 'published', sleep: noSleep, log: quiet, afterPublish: true }

  assert.deepEqual(await reconcile(pkgs, opts), { recovered: true, hadFailure: false })
  assert.match(execFileSync('git', ['--git-dir', r.origin, 'tag'], { encoding: 'utf8' }), /^@scope\/pkg@1\.2\.3$/m)

  calls.length = 0
  assert.deepEqual(await reconcile(pkgs, opts), { recovered: false, hadFailure: false })
  assert.ok(!calls.some((c) => c.includes('git push') || c.includes(' tag -a ')), 'a tag already on the remote is left alone')
})

test('a failed git tag is reported once, with no push attempts', async () => {
  const logs = []
  const calls = []
  const run = (cmd) => {
    calls.push(cmd)
    if (cmd.includes(' tag -a ')) return { ok: false, out: 'fatal: empty ident name not allowed\n' }
    return { ok: false, out: '' } // no remote tag, no local tag, no identity
  }
  const res = await reconcile([{ dir: 'd', name: 'pkg', version: '1.0.0' }], { run, stateOf: async () => 'published', sleep: noSleep, log: (l) => logs.push(l) })
  assert.deepEqual(res, { recovered: false, hadFailure: true })
  assert.ok(!calls.some((c) => c.startsWith('git push')), 'no push of a tag that does not exist')
  assert.ok(logs.some((l) => l === '::error::could not create the tag pkg@1.0.0: fatal: empty ident name not allowed'), logs.join('\n'))
})

test('findLive waits for a version this run published until npm shows it', async () => {
  // 2026-12-03: runtime@6.11.0 read as missing for minutes after its publish.
  const seen = new Map()
  const stateOf = async (c) => {
    const n = (seen.get(c.name) ?? 0) + 1
    seen.set(c.name, n)
    return c.name === 'late' && n < 3 ? 'missing' : 'published'
  }
  const tagged = []
  const sleeps = []
  const res = await findLive(
    [
      { name: 'early', version: '1.0.0' },
      { name: 'late', version: '2.0.0' },
    ],
    { settle: new Set(['early@1.0.0', 'late@2.0.0']), stateOf, rounds: 5, waitMs: 1000, sleep: async (ms) => sleeps.push(ms), log: quiet, onLive: async (c) => tagged.push(c.name) },
  )
  assert.deepEqual(res, { live: ['early@1.0.0', 'late@2.0.0'], missing: [], unknown: [] })
  assert.deepEqual(tagged, ['early', 'late'])
  assert.deepEqual(sleeps, [1000, 1000])
})

test('findLive checks a version outside the publish list once, and never waits for it', async () => {
  const sleeps = []
  const res = await findLive([{ name: 'old', version: '1.0.0' }], { settle: new Set(), stateOf: async () => 'missing', rounds: 5, waitMs: 1000, sleep: async (ms) => sleeps.push(ms), log: quiet })
  assert.deepEqual(res, { live: [], missing: [], unknown: [] })
  assert.deepEqual(sleeps, [])
})

test('reconcile reports a published-list version that never shows up instead of skipping it', async () => {
  const logs = []
  let checks = 0
  const res = await reconcile([{ dir: 'd', name: '@scope/new', version: '0.1.0' }], {
    published: ['@scope/new@0.1.0'],
    run: () => ({ ok: false, out: '' }),
    stateOf: async () => {
      checks++
      return 'missing'
    },
    rounds: 3,
    waitMs: 1,
    sleep: noSleep,
    log: (l) => logs.push(l),
  })
  assert.deepEqual(res, { recovered: false, hadFailure: true })
  assert.equal(checks, 4, 'one check plus 3 re-checks')
  assert.ok(logs.some((l) => l.startsWith('::error::@scope/new@0.1.0 was in this run\'s publish list but is still not on npm')), logs.join('\n'))
})

test('the Release workflow hands the publish list to the reconcile step only when the publish ran', () => {
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  const step = wf.split(/\n(?=      - )/).find((s) => s.includes('- name: Tag and release what npm has'))
  assert.ok(step, 'reconcile step not found')
  assert.match(step, /PUBLISH_OUTCOME: \$\{\{ steps\.publish\.outcome \}\}/)
  assert.match(step, /reconcile-release-tags\.mjs --after-publish --packages-file "\$PENDING_FILE"/)
})

test('envCount falls back on a malformed or unset value instead of yielding NaN', () => {
  assert.equal(envCount(undefined, 20), 20)
  assert.equal(envCount('', 20), 20)
  assert.equal(envCount('abc', 20), 20)
  assert.equal(envCount('-1', 20), 20)
  assert.equal(envCount('1.5', 20), 20)
  assert.equal(envCount('0', 20), 0)
  assert.equal(envCount('5', 20), 5)
})
