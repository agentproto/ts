// Guards scripts/checks.mjs (the repo-gate runner) and its registry: a failing
// entry must fail the run with its own exit code and stop the group, and the
// workflows must call every group instead of repeating its commands as steps.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHECKS } from './checks.registry.mjs'
import { ROOT, exitCodeOf, render, runChecks } from './checks.mjs'

const RUNNER = fileURLToPath(new URL('./checks.mjs', import.meta.url))
const node = process.execPath
const entry = (id, code) => ({ id, group: 'g', step: `step ${id}`, cmd: [node, '-e', `process.exit(${code})`] })
const quiet = { log: () => {}, gha: false }

function withRegistry(checks, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'checks-test-'))
  try {
    const file = join(dir, 'registry.mjs')
    writeFileSync(file, `export const CHECKS = ${JSON.stringify(checks)}\n`)
    return fn(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const cli = (args) => spawnSync(node, [RUNNER, ...args], { encoding: 'utf8' })

describe('runChecks', () => {
  it('passes when every entry exits 0', () => {
    const res = runChecks([entry('a', 0), entry('b', 0)], quiet)
    assert.equal(res.code, 0)
    assert.deepEqual(res.ran, ['a', 'b'])
  })

  it('fails with the exit code of the first failing entry and runs nothing after it', () => {
    const res = runChecks([entry('a', 0), entry('b', 3), entry('c', 0)], quiet)
    assert.equal(res.code, 3)
    assert.equal(res.failed.id, 'b')
    assert.deepEqual(res.ran, ['a', 'b'])
  })

  it('reports 127 for a command that cannot start, like bash', () => {
    const res = runChecks([{ id: 'x', group: 'g', step: 'x', cmd: ['definitely-not-a-command-k4'] }], quiet)
    assert.equal(res.code, 127)
  })

  it('maps a signal to 128 + its number, like bash', () => {
    assert.equal(exitCodeOf({ status: null, signal: 'SIGTERM' }), 143)
  })

  it('prints a GitHub Actions error line naming the failing step', () => {
    const lines = []
    runChecks([entry('b', 4)], { log: (l) => lines.push(l), gha: true })
    assert.ok(lines.some((l) => l.startsWith('::error::step b failed')), lines.join('\n'))
  })
})

describe('checks.mjs CLI', () => {
  it('exits non-zero when a registry entry exits non-zero', () => {
    withRegistry([entry('ok', 0), entry('bad', 5), entry('never', 0)], (file) => {
      const res = cli(['--registry', file, '--group', 'g'])
      assert.equal(res.status, 5, res.stdout + res.stderr)
    })
  })

  it('exits 0 when the whole group passes', () => {
    withRegistry([entry('ok', 0)], (file) => {
      const res = cli(['--registry', file, '--group', 'g'])
      assert.equal(res.status, 0, res.stdout + res.stderr)
    })
  })

  it('exits 2 on an unknown group, a missing group or an unknown flag', () => {
    withRegistry([entry('ok', 0)], (file) => {
      assert.equal(cli(['--registry', file, '--group', 'nope']).status, 2)
      assert.equal(cli(['--registry', file]).status, 2)
      assert.equal(cli(['--registry', file, '--bogus']).status, 2)
    })
  })

  it('--list prints the commands and runs none', () => {
    withRegistry([entry('bad', 9)], (file) => {
      const res = cli(['--registry', file, '--group', 'g', '--list'])
      assert.equal(res.status, 0)
      assert.match(res.stdout, /^bad\t/)
    })
  })
})

describe('registry', () => {
  const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  const release = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')
  const groups = [...new Set(CHECKS.map((c) => c.group))]

  it('has unique ids and well-formed entries', () => {
    assert.equal(new Set(CHECKS.map((c) => c.id)).size, CHECKS.length)
    for (const c of CHECKS) {
      assert.ok(c.id && c.group && c.step, JSON.stringify(c))
      assert.ok(Array.isArray(c.cmd) && c.cmd.length > 0 && c.cmd.every((a) => typeof a === 'string'), c.id)
    }
  })

  it('points at scripts that exist', () => {
    for (const c of CHECKS) {
      const script = c.cmd.find((a) => /^scripts\/.+\.(mjs|sh)$/.test(a))
      assert.ok(script, `${c.id}: no script path`)
      assert.ok(existsSync(join(ROOT, script)), `${c.id}: ${script} is missing`)
    }
  })

  it('every group is run by ci.yml, and release also by release.yml', () => {
    for (const g of groups) assert.match(ci, new RegExp(`run: node scripts/checks\\.mjs --group ${g}$`, 'm'), g)
    assert.match(release, /run: node scripts\/checks\.mjs --group release$/m)
  })

  it('no registry command is also run as its own workflow step', () => {
    for (const c of CHECKS) {
      const line = render(c.cmd)
      for (const [name, wf] of [['ci.yml', ci], ['release.yml', release]]) {
        const hits = wf.split('\n').filter((l) => l.replace(/^\s*(run:\s*)?/, '').trim() === line)
        assert.deepEqual(hits, [], `${name} still runs \`${line}\` (${c.id}) outside the runner`)
      }
    }
  })
})
