import { test } from 'node:test'
import assert from 'node:assert/strict'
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
