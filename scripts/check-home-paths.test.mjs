import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGES, isOffending, offendersOf, scan } from './check-home-paths.mjs'

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'home-paths-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const FAULTY = 'const file = resolve(homedir(), ".agentproto", "runtime.json")'

test('a line that builds the default home by hand is offending', () => {
  assert.equal(isOffending(`  return ${FAULTY}`), true)
  assert.equal(isOffending("join(homedir(), '.agentproto', 'x')"), true)
})

test('a line that names AGENTPROTO_HOME, a comment, or another path is not', () => {
  assert.equal(isOffending('const own = process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")'), false)
  assert.equal(isOffending(`// ${FAULTY}`), false)
  assert.equal(isOffending(` * ${FAULTY}`), false)
  assert.equal(isOffending('join(homedir(), ".claude")'), false)
  assert.equal(isOffending('resolve(agentprotoHome(), "runtime.json")'), false)
})

test('a faulty line in a package source turns the check red, and names the file, the line and what to write', () => {
  const root = tree({ 'packages/cli/src/commands/_x.ts': `const a = 1\n${FAULTY}\n` })
  try {
    assert.deepEqual(offendersOf(root), [`packages/cli/src/commands/_x.ts:2: ${FAULTY}`])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the same line in a test, a declaration, an exempt file or another package is left alone', () => {
  const root = tree({
    'packages/cli/src/__tests__/a.ts': FAULTY,
    'packages/cli/src/a.test.ts': FAULTY,
    'packages/cli/src/a.d.ts': FAULTY,
    'packages/cli/src/commands/daemon.ts': FAULTY,
    'packages/cli/src/commands/daemon/unit.ts': FAULTY,
    'packages/cli/src/onboarding/wizard.ts': FAULTY,
    'packages/runtime/src/agentproto-home.ts': FAULTY,
    'packages/elsewhere/src/a.ts': FAULTY,
  })
  try {
    assert.deepEqual(offendersOf(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the repository itself is clean, and every listed package was read', () => {
  assert.deepEqual(scan(join(dirname(fileURLToPath(import.meta.url)), '..')), { offenders: [], unread: [] })
})

test('a listed package that is absent, or has no source file, is reported as unread, so the check is not green on nothing', () => {
  const files = Object.fromEntries(PACKAGES.map((pkg) => [`packages/${pkg}/src/a.ts`, 'export const a = 1\n']))
  const whole = tree(files)
  const missing = tree(Object.fromEntries(Object.entries(files).filter(([path]) => !path.includes('/sentinel/'))))
  const commentOnly = tree({ ...files, 'packages/sentinel/src/a.ts': '// only a comment\n', 'packages/sentinel/src/notes.md': 'x' })
  const noTs = tree({ ...Object.fromEntries(Object.entries(files).filter(([path]) => !path.includes('/auth/'))), 'packages/auth/src/readme.md': 'x' })
  try {
    assert.deepEqual(scan(whole), { offenders: [], unread: [] })
    assert.deepEqual(scan(missing).unread, ['sentinel'])
    assert.deepEqual(scan(commentOnly).unread, [])
    assert.deepEqual(scan(noTs).unread, ['auth'])
  } finally {
    for (const root of [whole, missing, commentOnly, noTs]) rmSync(root, { recursive: true, force: true })
  }
})
