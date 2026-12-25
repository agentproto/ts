import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { versionPackages } from './version-packages.mjs'

const VERSION = 'pnpm changeset version'
const REFRESH = 'pnpm --filter @agentproto/runtime catalog:first-party'

/** Runs versionPackages with fake commands; `codes` maps a command to its exit code. */
function simulate({ bumped, codes = {} }) {
  const calls = []
  const logs = []
  const code = versionPackages({
    run: (command, args) => {
      const line = [command, ...args].join(' ')
      calls.push(line)
      return codes[line] ?? 0
    },
    runtimeVersion: () => (bumped && calls.includes(VERSION) ? '1.0.1' : '1.0.0'),
    log: (line) => logs.push(line),
    propagate: () => [],
  })
  return { code, calls, logs }
}

test('refreshes the embedded app list after a runtime bump', () => {
  const { code, calls } = simulate({ bumped: true })
  assert.equal(code, 0)
  assert.deepEqual(calls, [VERSION, REFRESH])
})

test('leaves the list alone when the runtime is not released', () => {
  const { code, calls } = simulate({ bumped: false })
  assert.equal(code, 0)
  assert.deepEqual(calls, [VERSION])
})

test('a failed refresh warns and does not block the release', () => {
  const { code, logs } = simulate({ bumped: true, codes: { [REFRESH]: 1 } })
  assert.equal(code, 0)
  assert.match(logs.join('\n'), /::warning::/)
})

test('a failed changeset version fails and refreshes nothing', () => {
  const { code, calls } = simulate({ bumped: true, codes: { [VERSION]: 3 } })
  assert.equal(code, 3)
  assert.deepEqual(calls, [VERSION])
})

const workflow = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/^\s*#.*$/gm, '')

test('release.yml refreshes the app list, catalog-sync.yml does not', () => {
  assert.match(workflow('release.yml'), /version: node scripts\/version-packages\.mjs/)
  assert.doesNotMatch(workflow('catalog-sync.yml'), /first-party|@agentproto\/runtime/)
})
