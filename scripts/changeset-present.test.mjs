import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideChangesetPresence, evaluateChangesetPresence } from './changeset-present.mjs'

const published = ['packages/agent/src/schema.ts']

test('a published change with no added changeset is owed and missing', () => {
  const r = decideChangesetPresence({ title: 'specs: sync', publishedChanges: published, addedChangesets: [] })
  assert.equal(r.ok, false)
  assert.match(r.reason, /no changeset/)
})

test('a published change with an added changeset is present, and names it', () => {
  const r = decideChangesetPresence({
    title: 'feat: x',
    publishedChanges: published,
    addedChangesets: ['.changeset/agent-behaviors.md'],
  })
  assert.equal(r.ok, true)
  assert.match(r.reason, /agent-behaviors\.md/)
})

test('the changeset README alone does not count as a changeset', () => {
  const r = decideChangesetPresence({
    title: 'feat: x',
    publishedChanges: published,
    addedChangesets: ['.changeset/README.md'],
  })
  assert.equal(r.ok, false)
})

test('nothing reaching the published surface owes nothing', () => {
  const r = decideChangesetPresence({ title: 'ci: x', publishedChanges: [], addedChangesets: [] })
  assert.equal(r.ok, true)
})

test('a Version Packages PR owes nothing even with published changes', () => {
  const r = decideChangesetPresence({
    title: 'chore(release): version packages',
    publishedChanges: published,
    addedChangesets: [],
  })
  assert.equal(r.ok, true)
})

// git stub: answers the two diffs the evaluation runs, keyed on --diff-filter.
const gitOf = ({ pkg = [], added = [] }) => (args) => (args.includes('--diff-filter=A') ? added : pkg)
const identity = (paths) => paths

test('evaluate: owed and missing is exit 1, on the requested range', () => {
  const seen = []
  const git = (args) => {
    seen.push(args.find((a) => a.includes('...')))
    return gitOf({ pkg: published })(args)
  }
  const r = evaluateChangesetPresence({ rev: 'abc123', base: 'origin/release', git, published: identity })
  assert.equal(r.code, 1)
  assert.deepEqual([...new Set(seen)], ['origin/release...abc123'])
})

test('evaluate: owed and present is exit 0', () => {
  const git = gitOf({ pkg: published, added: ['.changeset/x.md'] })
  assert.equal(evaluateChangesetPresence({ git, published: identity }).code, 0)
})

test('evaluate: paths that do not reach the published surface owe nothing', () => {
  const git = gitOf({ pkg: ['packages/agent/docs/notes.md'] })
  assert.equal(evaluateChangesetPresence({ git, published: () => [] }).code, 0)
})

test('evaluate: an unresolvable base is exit 2, never a missing-changeset answer', () => {
  const git = () => {
    const err = new Error('Command failed')
    err.stderr = "fatal: bad revision 'origin/main...HEAD'\nmore"
    throw err
  }
  const r = evaluateChangesetPresence({ git, published: identity })
  assert.equal(r.code, 2)
  assert.equal(r.reason, "Could not evaluate origin/main...HEAD: fatal: bad revision 'origin/main...HEAD'")
})

// The CLI end to end, in a throwaway repository: the process exit code is the
// contract the workflow reads (0 present or not owed, 1 owed and missing,
// 2 could not evaluate).
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'changeset-present.mjs')

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), 'changeset-present-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const write = (rel, content) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  const commit = (message) => {
    git('add', '-A')
    git('commit', '-q', '-m', message)
  }
  git('init', '-q')
  write('packages/core/package.json', JSON.stringify({ name: '@scope/core', version: '1.0.0', files: ['dist'] }))
  write('packages/core/src/index.ts', 'export const a = 1\n')
  write('.changeset/README.md', 'changesets\n')
  commit('base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  return { root, write, commit }
}

function cli(root, ...args) {
  const r = spawnSync(process.execPath, [CLI, '--root', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PR_TITLE: 'feat: x' },
  })
  return { code: r.status, out: r.stdout.trim() }
}

test('cli: exits 1 when a published path changed and the branch adds no changeset', () => {
  const { root, write, commit } = tempRepo()
  try {
    write('packages/core/src/index.ts', 'export const a = 2\n')
    commit('change')
    const r = cli(root)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /no changeset/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli: exits 0 once the branch adds a changeset, and for a docs-only change', () => {
  const { root, write, commit } = tempRepo()
  try {
    write('packages/core/docs/notes.md', 'notes\n')
    commit('docs')
    assert.equal(cli(root).code, 0)
    write('packages/core/src/index.ts', 'export const a = 2\n')
    write('.changeset/bump.md', '---\n"@scope/core": patch\n---\n\nBump.\n')
    commit('change with changeset')
    const r = cli(root)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /\.changeset\/bump\.md/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli: exits 2, not 1, when the base cannot be resolved', () => {
  const { root, write, commit } = tempRepo()
  try {
    write('packages/core/src/index.ts', 'export const a = 2\n')
    commit('change')
    const r = cli(root, '--base', 'origin/absent')
    assert.equal(r.code, 2, r.out)
    assert.match(r.out, /^Could not evaluate origin\/absent\.\.\.HEAD/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli: exits 2, not 1, when the root is not a repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'changeset-present-norepo-'))
  try {
    const r = cli(root)
    assert.equal(r.code, 2, r.out)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cli: still evaluates when reached through a symlinked path (no silent exit 0)', () => {
  const { root, write, commit } = tempRepo()
  const links = mkdtempSync(join(tmpdir(), 'changeset-present-link-'))
  try {
    write('packages/core/src/index.ts', 'export const a = 2\n')
    commit('change')
    const linked = join(links, 'scripts')
    symlinkSync(dirname(CLI), linked, 'dir')
    const r = spawnSync(process.execPath, [join(linked, 'changeset-present.mjs'), '--root', root], {
      encoding: 'utf8',
      env: { ...process.env, PR_TITLE: 'feat: x' },
    })
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stdout, /no changeset/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(links, { recursive: true, force: true })
  }
})
