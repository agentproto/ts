import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { runTrial, workFolderProblem } from './provision-trial.mjs'

// The work folders live under the home folder: the data-location control the
// real tools apply refuses a temporary folder.
const base = await mkdtemp(join(homedir(), '.provision-trial-test-'))
test.after(() => rm(base, { recursive: true, force: true }))

async function walk(dir, prefix = '') {
  const out = []
  for (const name of (await readdir(dir)).sort()) {
    const full = join(dir, name)
    if ((await stat(full)).isDirectory()) out.push(...(await walk(full, `${prefix}${name}/`)))
    else out.push([`${prefix}${name}`, createHash('sha256').update(await readFile(full)).digest('hex')])
  }
  return out
}

/** A fake install: two invented apps, installed by hand, with data and state. */
async function fakeSource(name) {
  const root = join(base, name)
  const source = join(root, 'daemon')
  const apps = []
  for (const slug of ['notes', 'tasks']) {
    const appId = `@acme/${slug}`
    const dataDir = join(source, 'data', slug)
    const stateDir = join(source, 'state', slug)
    await mkdir(dataDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(dataDir, 'note.txt'), `${slug} data`)
    await writeFile(join(stateDir, 'events.jsonl'), `${slug} state\n`)
    apps.push({ appId, dir: join(root, 'code', slug), dataDir, stateDir, installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', source: { kind: 'local' } })
  }
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'apps.json'), JSON.stringify({ apps }))
  const bundles = join(root, 'bundles')
  await mkdir(bundles, { recursive: true })
  for (const slug of ['notes', 'tasks']) await writeFile(join(bundles, `${slug}-2.0.0.agentapp`), 'bundle')
  return { root, source, bundles, work: join(root, 'work'), apps: apps.map(a => a.appId) }
}

/** An engine that behaves like the tools should: nothing of the data moves. */
function fakeEngine({ provisionAction = 'kept', damage } = {}) {
  return async paths => {
    const state = JSON.parse(await readFile(paths.persistPath, 'utf8'))
    const calls = []
    return {
      calls,
      async provision({ dir }) {
        calls.push(['provision', dir])
        return { action: provisionAction }
      },
      async installBundle(file) {
        calls.push(['install', file])
        for (const record of state.apps) record.dir = join(paths.appsDir, 'new')
        if (damage !== undefined) await damage(state)
      },
      async unpack(file, dest) {
        await mkdir(dest, { recursive: true })
        return dest
      },
      record: appId => state.apps.find(a => a.appId === appId),
      manifest: async dir => new Map(await walk(dir)),
      compare(before, after) {
        const added = [...after.keys()].filter(k => !before.has(k))
        const removed = [...before.keys()].filter(k => !after.has(k))
        const changed = [...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k))
        return { added, removed, changed }
      },
      async close() {},
    }
  }
}

test('no difference: the copy is played, the source is untouched, and the report says so', async () => {
  const f = await fakeSource('clean')
  const before = await walk(f.source)
  const lines = []
  const { ok, report } = await runTrial({ from: f.source, apps: f.apps, bundles: f.bundles, work: f.work }, fakeEngine(), l => lines.push(l))
  assert.equal(ok, true)
  assert.equal(report.differences, 0)
  assert.deepEqual(lines, ['No difference in data, state or record for @acme/notes.', 'No difference in data, state or record for @acme/tasks.'])
  assert.deepEqual(report.apps.map(a => a.passes.map(p => p.pass)), [['provision', 'install'], ['provision', 'install']])
  assert.deepEqual(await walk(f.source), before)
  // The copy's records point inside the work folder.
  const copy = JSON.parse(await readFile(join(f.work, 'apps.json'), 'utf8'))
  for (const app of copy.apps) {
    assert.ok(relative(f.work, app.dataDir).startsWith('data'))
    assert.ok(relative(f.work, app.stateDir).startsWith('state'))
  }
  assert.equal(JSON.parse(await readFile(join(f.work, 'rapport.json'), 'utf8')).differences, 0)
})

test('the first difference stops the run and is in the report', async () => {
  const f = await fakeSource('damaged')
  const damage = async state => {
    await writeFile(join(state.apps[0].dataDir, 'extra.txt'), 'written by the install')
  }
  const { ok, report } = await runTrial({ from: f.source, apps: f.apps, bundles: f.bundles, work: f.work }, fakeEngine({ damage }))
  assert.equal(ok, false)
  assert.deepEqual(report.apps[0].passes.at(-1), { pass: 'install', differences: ['data added: extra.txt'] })
  assert.equal(report.apps.length, 1)
  assert.equal(JSON.parse(await readFile(join(f.work, 'rapport.json'), 'utf8')).differences, 1)
})

test('a provision that is not kept is a difference', async () => {
  const f = await fakeSource('not-kept')
  const { ok, report } = await runTrial({ from: f.source, apps: f.apps, bundles: f.bundles, work: f.work }, fakeEngine({ provisionAction: 'installed' }))
  assert.equal(ok, false)
  assert.deepEqual(report.apps[0].passes[0].differences, ['app_provision answered "installed", not "kept"'])
})

test('the guard stops before any install when a data path still points outside the work folder', async () => {
  const f = await fakeSource('outside')
  const state = JSON.parse(await readFile(join(f.source, 'apps.json'), 'utf8'))
  state.apps[0].dataBinds = [{ path: join(f.root, 'elsewhere') }]
  await writeFile(join(f.source, 'apps.json'), JSON.stringify(state))
  const opened = []
  await assert.rejects(
    runTrial({ from: f.source, apps: f.apps, bundles: f.bundles, work: f.work }, async () => { opened.push(1); return {} }),
    err => err.message.startsWith(`Refusing to run: ${join(f.root, 'elsewhere')} still points outside the work folder`),
  )
  assert.deepEqual(opened, [])
  await assert.rejects(stat(join(f.work, 'apps.json')))
})

test('a work folder in a temporary folder or a git repository is refused', async t => {
  const f = await fakeSource('refused')
  const tmpRoot = await mkdtemp(join(tmpdir(), 'provision-trial-'))
  t.after(() => rm(tmpRoot, { recursive: true, force: true }))
  const tmpWork = join(tmpRoot, 'work')
  await assert.rejects(runTrial({ from: f.source, apps: f.apps, bundles: f.bundles, work: tmpWork }, fakeEngine()), /Refusing to run: .* is in a temporary folder/)
  await mkdir(join(f.root, 'repo', '.git'), { recursive: true })
  assert.match(await workFolderProblem(join(f.root, 'repo', 'work')), /inside a git repository/)
  assert.equal(await workFolderProblem(f.work), undefined)
})

test('an app the source does not have, and a missing bundle, are errors', async () => {
  const f = await fakeSource('missing')
  await assert.rejects(runTrial({ from: f.source, apps: ['@acme/ghost'], bundles: f.bundles, work: f.work }, fakeEngine()), /no app "@acme\/ghost"/)
  await rm(join(f.bundles, 'notes-2.0.0.agentapp'))
  await assert.rejects(runTrial({ from: f.source, apps: ['@acme/notes'], bundles: f.bundles, work: join(f.root, 'work2') }, fakeEngine()), /No \.agentapp for "@acme\/notes"/)
})
