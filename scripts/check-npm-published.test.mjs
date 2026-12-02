import { test } from 'node:test'
import assert from 'node:assert/strict'

import { checkPublished, parseVersionList, versionState } from './check-npm-published.mjs'

const manifest = (provenance) => ({ dist: provenance ? { attestations: { url: 'x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } : {} })

/** fetch answering from `table[name@version]`: a status, [status, body] or an Error. */
function fakeFetch(table, calls = []) {
  return async (url) => {
    calls.push(url)
    const [, path] = url.split('https://registry.npmjs.org/')
    const i = path.lastIndexOf('/')
    const key = `${decodeURIComponent(path.slice(0, i))}@${decodeURIComponent(path.slice(i + 1))}`
    const entry = typeof table === 'function' ? table(key) : table[key]
    if (entry instanceof Error) throw entry
    const [status, body] = Array.isArray(entry) ? entry : [entry ?? 404, {}]
    return { status, json: async () => body }
  }
}

const noWait = { sleep: async () => {}, log: () => {} }

test('parseVersionList: name@version lines, scoped names kept, duplicates and blanks dropped', () => {
  assert.deepEqual(parseVersionList('@agentproto/cli@1.41.0\n\ncreate-agentproto-app@0.3.13\n@agentproto/cli@1.41.0\nnot-a-version\n'), [
    { name: '@agentproto/cli', version: '1.41.0' },
    { name: 'create-agentproto-app', version: '0.3.13' },
  ])
})

test('versionState: reads the version manifest, scoped name escaped', async () => {
  const calls = []
  const s = await versionState({ name: '@agentproto/cli', version: '1.41.0' }, fakeFetch({ '@agentproto/cli@1.41.0': [200, manifest(true)] }, calls))
  assert.deepEqual(s, { state: 'published', provenance: true })
  assert.equal(calls[0], 'https://registry.npmjs.org/@agentproto%2fcli/1.41.0')
  assert.deepEqual(await versionState({ name: 'a', version: '1.0.0' }, fakeFetch({ 'a@1.0.0': [200, manifest(false)] })), { state: 'published', provenance: false })
  assert.equal((await versionState({ name: 'a', version: '1.0.0' }, fakeFetch({}))).state, 'missing')
  assert.equal((await versionState({ name: 'a', version: '1.0.0' }, fakeFetch({ 'a@1.0.0': 503 }))).state, 'unknown')
  assert.equal((await versionState({ name: 'a', version: '1.0.0' }, fakeFetch({ 'a@1.0.0': new Error('offline') }))).state, 'unknown')
})

test('checkPublished: the 2026-12-02 shape, one package refused (E403) while the rest published', async () => {
  const versions = parseVersionList('@agentproto/cli@1.41.0\ncreate-agentproto-app@0.3.13\n')
  const res = await checkPublished(versions, { fetchImpl: fakeFetch({ '@agentproto/cli@1.41.0': [200, manifest(true)] }), rounds: 3, ...noWait })
  assert.deepEqual(res, { missing: ['create-agentproto-app@0.3.13'], noProvenance: [], unknown: [] })
})

test('checkPublished: a version that shows up on a later round is not missing', async () => {
  let round = 0
  const fetchImpl = fakeFetch(() => (++round >= 2 ? [200, manifest(true)] : 404))
  const res = await checkPublished([{ name: 'a', version: '1.0.0' }], { fetchImpl, rounds: 3, ...noWait })
  assert.deepEqual(res.missing, [])
})

test('checkPublished: reports versions without provenance and unconfirmed ones separately', async () => {
  const res = await checkPublished(parseVersionList('a@1.0.0\nb@1.0.0\n'), {
    fetchImpl: fakeFetch({ 'a@1.0.0': [200, manifest(false)], 'b@1.0.0': 500 }),
    rounds: 2,
    ...noWait,
  })
  assert.deepEqual(res.noProvenance, ['a@1.0.0'])
  assert.deepEqual(res.missing, [])
  assert.equal(res.unknown.length, 1)
})
