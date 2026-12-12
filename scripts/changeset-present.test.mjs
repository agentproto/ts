import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideChangesetPresence } from './changeset-present.mjs'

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
