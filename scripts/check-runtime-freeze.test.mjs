import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check } from './check-runtime-freeze.mjs'

const baseline = { maxFlatFiles: 3, lineLimit: 100, frozenFiles: { 'a.ts': 150 } }
const ok = { flatCount: 3, sizes: { 'a.ts': 150, 'b.ts': 50 } }

test('passes at baseline', () => assert.deepEqual(check({ baseline, ...ok }), []))
test('fails on an added flat file', () =>
  assert.equal(check({ baseline, ...ok, flatCount: 4 }).length, 1))
test('fails on a new oversized file', () =>
  assert.equal(check({ baseline, ...ok, sizes: { ...ok.sizes, 'c.ts': 101 } }).length, 1))
test('fails when a frozen file grows', () =>
  assert.equal(check({ baseline, ...ok, sizes: { 'a.ts': 151 } }).length, 1))
test('fails on stale entries so the list only shrinks', () => {
  assert.equal(check({ baseline, ...ok, sizes: { 'a.ts': 90 } }).length, 1)
  assert.equal(check({ baseline, ...ok, sizes: { 'a.ts': 120 } }).length, 1)
  assert.equal(check({ baseline, ...ok, flatCount: 2 }).length, 1)
})
