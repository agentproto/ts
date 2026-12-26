import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { compareFingerprints, compareVersions, declaresServices, fingerprint, runTrial, workFolderProblem } from './provision-trial.mjs'

// The work folders live under the home folder: the data-location control the
// real tools apply refuses a temporary folder.
const base = await realpath(await mkdtemp(join(homedir(), '.provision-trial-test-')))
test.after(() => rm(base, { recursive: true, force: true }))

const SLUGS = ['notes', 'tasks']
const exists = path => access(path).then(() => true, () => false)

/** A fake install: two invented apps installed by hand, each with data and state under a marked root. */
async function fakeSource(name, { records = r => r } = {}) {
  const root = join(base, name)
  const source = join(root, 'daemon')
  const dataRoot = join(root, 'volume', 'data-root')
  const stateRoot = join(root, 'volume', 'state-root')
  await mkdir(dataRoot, { recursive: true })
  await mkdir(stateRoot, { recursive: true })
  await writeFile(join(dataRoot, '.agentproto-data-root.json'), JSON.stringify({ id: 'data-root-1', createdAt: '2026-01-01T00:00:00.000Z' }))
  await writeFile(join(stateRoot, '.agentproto-data-root.json'), JSON.stringify({ id: 'state-root-1', createdAt: '2026-01-01T00:00:00.000Z' }))
  const apps = []
  for (const slug of SLUGS) {
    const appId = `@acme/${slug}`
    const dataDir = join(dataRoot, slug)
    const stateDir = join(stateRoot, slug)
    await mkdir(dataDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(dataDir, 'note.txt'), `${slug} data`)
    await writeFile(join(dataDir, '.agentproto-app-data.json'), JSON.stringify({ appId, rootId: 'data-root-1', createdAt: '2026-01-01T00:00:00.000Z' }))
    await writeFile(join(stateDir, 'events.jsonl'), `${slug} state\n`)
    apps.push({
      appId, dir: join(root, 'code', slug), dataDir, stateDir, dataRootId: 'data-root-1', stateRootId: 'state-root-1',
      installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', source: { kind: 'local' },
    })
  }
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'apps.json'), JSON.stringify({ apps: records(apps) }))
  const bundles = join(root, 'bundles')
  await mkdir(bundles, { recursive: true })
  // The names `packApp` gives: `<safeId>-<version>.agentapp`, the scope's `@` dropped and its `/` made a `-`.
  for (const slug of SLUGS) await writeFile(join(bundles, `acme-${slug}-2.0.0.agentapp`), JSON.stringify({ id: `@acme/${slug}`, version: '2.0.0' }))
  return { root, source, bundles, work: join(root, 'work'), apps: apps.map(a => a.appId), dataRoot, stateRoot }
}

/** `unpack`: a bundle here is `{ id, version, services? }` in JSON; its folder gets an APP.md. */
async function unpack(file, dest) {
  const { id, version, services } = JSON.parse(await readFile(file, 'utf8'))
  await mkdir(join(dest, '.agentproto'), { recursive: true })
  await writeFile(join(dest, '.agentproto', 'APP.md'), `---\nschema: app/v1\nid: ${id}\n${services ? 'services:\n  - name: web\n' : ''}---\n`)
  return { dir: dest, id, version }
}

/** An engine that behaves like the tools should: nothing of the data moves. */
function fakeEngine({ provisionAction = 'kept', damage, seen } = {}) {
  return async ({ home }) => {
    seen?.push({ ...process.env })
    const apps = () => JSON.parse(readFileSync(join(home, 'apps.json'), 'utf8'))
    return {
      calls: [],
      async provision(args) {
        return { action: provisionAction, args }
      },
      async installBundle() {
        const state = apps()
        for (const record of state.apps) record.dir = join(home, 'apps', 'new')
        await writeFile(join(home, 'apps.json'), JSON.stringify(state))
        if (damage !== undefined) await damage(state)
      },
      async close() {},
    }
  }
}

const opts = f => ({ from: f.source, apps: f.apps, bundles: f.bundles, work: f.work, unpack })

test('a clean run: the copy is played inside the work folder, the source is untouched, the report says so', async () => {
  const f = await fakeSource('clean')
  const before = await fingerprint(f.root)
  const lines = []
  const seen = []
  const envBefore = { home: process.env.AGENTPROTO_HOME, root: process.env.AGENTPROTO_APP_DATA_ROOT }
  const sourceBefore = await fingerprint(f.source)
  const { ok, report } = await runTrial(opts(f), fakeEngine({ seen }), l => lines.push(l))
  assert.equal(ok, true)
  assert.equal(report.differences, 0)
  assert.deepEqual(lines, ['No difference in data, state or record for @acme/notes.', 'No difference in data, state or record for @acme/tasks.'])
  assert.deepEqual(report.apps.map(a => a.passes.map(p => p.pass)), [['provision', 'install'], ['provision', 'install']])
  // The environment pointed into the work folder when the engine opened, and is put back.
  const inWork = p => relative(f.work, p).split('/')[0] !== '..'
  assert.ok(inWork(seen[0].AGENTPROTO_HOME) && inWork(seen[0].AGENTPROTO_APP_DATA_ROOT) && inWork(seen[0].HOME))
  assert.deepEqual({ home: process.env.AGENTPROTO_HOME, root: process.env.AGENTPROTO_APP_DATA_ROOT }, envBefore)
  assert.deepEqual(await fingerprint(f.source), sourceBefore)
  assert.deepEqual(compareFingerprints(before, await fingerprint(f.root)).removed, [])
  // The copy's records point inside the work folder, under a copy of each root marker.
  const copy = JSON.parse(await readFile(join(f.work, 'home', 'apps.json'), 'utf8'))
  for (const app of copy.apps) {
    assert.ok(inWork(app.dataDir) && inWork(app.stateDir))
    assert.equal(JSON.parse(await readFile(join(app.dataDir, '..', '.agentproto-data-root.json'), 'utf8')).id, 'data-root-1')
    assert.equal(JSON.parse(await readFile(join(app.stateDir, '..', '.agentproto-data-root.json'), 'utf8')).id, 'state-root-1')
    assert.equal(app.dataRootId, 'data-root-1')
  }
  assert.equal(JSON.parse(await readFile(join(f.work, 'report.json'), 'utf8')).differences, 0)
})

test('app_provision is given the id and the folder of the package; the package is chosen by its own id and the highest version, not by file name', async () => {
  const f = await fakeSource('choice')
  const bundle = (name, id, version) => writeFile(join(f.bundles, name), JSON.stringify({ id, version }))
  await bundle('acme-notes-9.0.0.agentapp', '@acme/notes', '9.0.0')
  await bundle('acme-notes-10.0.0.agentapp', '@acme/notes', '10.0.0') // 10 after 9, which a sort of the names gets wrong
  await bundle('acme-notes-pro-99.0.0.agentapp', '@acme/notes-pro', '99.0.0') // a name that starts alike, another id
  await bundle('whatever.agentapp', '@acme/other', '1.0.0')
  await writeFile(join(f.bundles, 'broken.agentapp'), 'not json') // cannot be unpacked: left out
  const provisioned = []
  const engine = fakeEngine()
  const { report } = await runTrial({ ...opts(f), apps: ['@acme/notes'] }, async ctx => {
    const e = await engine(ctx)
    return { ...e, provision: async args => (provisioned.push(args), e.provision(args)) }
  })
  assert.equal(report.apps[0].bundle, 'acme-notes-10.0.0.agentapp')
  assert.equal(provisioned[0].appId, '@acme/notes')
  assert.ok(provisioned[0].dir.includes('unpacked'))
  assert.ok(compareVersions('10.0.0', '9.0.0') > 0 && compareVersions('1.0.0-rc.1', '1.0.0') < 0 && compareVersions('1.2.0', '1.10.0') < 0)
})

test('the first difference stops the run and is in the report', async () => {
  const f = await fakeSource('damaged')
  const damage = async state => {
    await writeFile(join(state.apps[0].dataDir, 'extra.txt'), 'written by the install')
  }
  const { ok, report } = await runTrial(opts(f), fakeEngine({ damage }))
  assert.equal(ok, false)
  assert.deepEqual(report.apps[0].passes.at(-1), { pass: 'install', differences: ['data added: extra.txt'] })
  assert.equal(report.apps.length, 1)
  assert.equal(JSON.parse(await readFile(join(f.work, 'report.json'), 'utf8')).differences, 1)
})

test('a provision that is not kept is a difference', async () => {
  const f = await fakeSource('not-kept')
  const { ok, report } = await runTrial(opts(f), fakeEngine({ provisionAction: 'installed' }))
  assert.equal(ok, false)
  assert.deepEqual(report.apps[0].passes[0].differences, ['app_provision answered "installed", not "kept"'])
})

const refused = async (f, pattern, mutate) => {
  if (mutate) await mutate(f)
  const opened = []
  await assert.rejects(runTrial(opts(f), async () => (opened.push(1), {})), pattern)
  assert.deepEqual(opened, [])
  await assert.rejects(stat(join(f.work, 'home', 'apps.json')))
}

test('a symbolic link that leaves the data or the state folder is refused', async () => {
  const f = await fakeSource('link-data')
  await refused(f, /Refusing to run: .*leads outside the data folder of @acme\/notes/, async g => {
    await mkdir(join(g.root, 'real-data'), { recursive: true })
    await symlink(join(g.root, 'real-data'), join(g.dataRoot, 'notes', 'escape'))
  })
  const s = await fakeSource('link-state')
  await refused(s, /leads outside the state folder of @acme\/notes/, async g => {
    await symlink('/', join(g.stateRoot, 'notes', 'root'))
  })
})

/** A folder outside the install that a link would lead to, with what is in it, to show it is neither read nor written. */
async function realTarget(f, name) {
  const target = join(f.root, name)
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'real.txt'), 'the real data')
  return { target, before: await fingerprint(target) }
}

test('a data folder that is itself a symbolic link is refused before anything is copied, and its target is neither read nor written', async () => {
  const f = await fakeSource('root-link-data')
  const { target, before } = await realTarget(f, 'real-notes-data')
  await refused(f, /Refusing to run: the data folder of @acme\/notes \(.*\) is a symbolic link/, async g => {
    await rm(join(g.dataRoot, 'notes'), { recursive: true })
    await symlink(target, join(g.dataRoot, 'notes'))
  })
  assert.deepEqual(await fingerprint(target), before)
  assert.equal(await exists(join(f.work, 'data')), false) // nothing was copied
})

test('a state folder that is itself a symbolic link is refused before anything is copied, and its target is neither read nor written', async () => {
  const f = await fakeSource('root-link-state')
  const { target, before } = await realTarget(f, 'real-notes-state')
  await refused(f, /Refusing to run: the state folder of @acme\/notes \(.*\) is a symbolic link/, async g => {
    await rm(join(g.stateRoot, 'notes'), { recursive: true })
    await symlink(target, join(g.stateRoot, 'notes'))
  })
  assert.deepEqual(await fingerprint(target), before)
  assert.equal(await exists(join(f.work, 'state')), false)
})

test('a work folder that is a link, or under one, is refused and nothing is written where it leads', async () => {
  const f = await fakeSource('work-link')
  const { target, before } = await realTarget(f, 'elsewhere')
  await symlink(target, join(f.root, 'work-link'))
  await assert.rejects(runTrial({ ...opts(f), work: join(f.root, 'work-link') }, fakeEngine()), /the path of .* goes through a symbolic link/)
  await assert.rejects(runTrial({ ...opts(f), work: join(f.root, 'work-link', 'inner') }, fakeEngine()), /the path of .* goes through a symbolic link/)
  assert.deepEqual(await fingerprint(target), before)
})

test('a symbolic link that stays inside its folder is copied as it is and compared', async () => {
  const f = await fakeSource('link-inside')
  await symlink('note.txt', join(f.dataRoot, 'notes', 'alias'))
  const { ok } = await runTrial({ ...opts(f), apps: ['@acme/notes'] }, fakeEngine())
  assert.equal(ok, true)
})

test('a record with no dataDir or no stateDir is refused', async () => {
  const noData = await fakeSource('no-data', { records: apps => apps.map(({ dataDir, ...a }, i) => (i === 0 ? a : { ...a, dataDir })) })
  await refused(noData, /the record of @acme\/notes has no dataDir/)
  const noState = await fakeSource('no-state', { records: apps => apps.map(({ stateDir, ...a }, i) => (i === 0 ? a : { ...a, stateDir })) })
  await refused(noState, /the record of @acme\/notes has no stateDir/)
})

test('a root id whose marker cannot be read is refused', async () => {
  const f = await fakeSource('root-missing')
  await refused(f, /the data root marker of @acme\/notes \(data-root-1\) cannot be read/, async g => {
    await rm(join(g.dataRoot, '.agentproto-data-root.json'))
  })
  const m = await fakeSource('root-other')
  await refused(m, /the state root marker of @acme\/notes \(state-root-1\) cannot be read/, async g => {
    await writeFile(join(g.stateRoot, '.agentproto-data-root.json'), JSON.stringify({ id: 'another', createdAt: 'x' }))
  })
})

test('an app that declares services, in its installed code or in its package, is refused', async () => {
  const f = await fakeSource('services-installed')
  await refused(f, /@acme\/notes declares services/, async g => {
    await mkdir(join(g.root, 'code', 'notes', '.agentproto'), { recursive: true })
    await writeFile(join(g.root, 'code', 'notes', '.agentproto', 'APP.md'), '---\nid: "@acme/notes"\nservices:\n  - name: web\n---\n')
  })
  const p = await fakeSource('services-package')
  await refused(p, /the package acme-notes-2\.0\.0\.agentapp declares services/, async g => {
    await writeFile(join(g.bundles, 'acme-notes-2.0.0.agentapp'), JSON.stringify({ id: '@acme/notes', version: '2.0.0', services: true }))
  })
  assert.equal(declaresServices('---\nid: a\nservices: []\n---\n'), false)
  assert.equal(declaresServices('---\nid: a\nservices:\n  - name: x\n---\n'), true)
  assert.equal(declaresServices('---\nid: a\n---\nservices: x\n'), false)
})

test('a work folder in a temporary folder, in a git repository, not empty, or nested with the source is refused', async t => {
  const f = await fakeSource('refused')
  const tmpRoot = await mkdtemp(join(tmpdir(), 'provision-trial-'))
  t.after(() => rm(tmpRoot, { recursive: true, force: true }))
  await assert.rejects(runTrial({ ...opts(f), work: join(tmpRoot, 'work') }, fakeEngine()), /Refusing to run: .* is in a temporary folder/)
  await mkdir(join(f.root, 'repo', '.git'), { recursive: true })
  assert.match(await workFolderProblem(join(f.root, 'repo', 'work')), /inside a git repository/)
  assert.equal(await workFolderProblem(f.work), undefined)
  await mkdir(f.work, { recursive: true })
  await writeFile(join(f.work, 'old.txt'), 'x')
  await assert.rejects(runTrial(opts(f), fakeEngine()), /is not empty/)
  await assert.rejects(runTrial({ ...opts(f), work: join(f.source, 'work') }, fakeEngine()), /nested in each other/)
  await assert.rejects(runTrial({ ...opts(f), from: join(f.root) , work: f.root }, fakeEngine()), /nested in each other/)
})

test('an app the source does not have, and a missing bundle, are errors', async () => {
  const f = await fakeSource('missing')
  await assert.rejects(runTrial({ ...opts(f), apps: ['@acme/ghost'] }, fakeEngine()), /no app "@acme\/ghost"/)
  await rm(join(f.bundles, 'acme-notes-2.0.0.agentapp'))
  await assert.rejects(runTrial({ ...opts(f), apps: ['@acme/notes'], work: join(f.root, 'work2') }, fakeEngine()), /No \.agentapp for "@acme\/notes"/)
})

test('other AGENTPROTO_* variables are removed while the engine runs and put back afterwards', async () => {
  const f = await fakeSource('inherited-env')
  const seen = []
  process.env.AGENTPROTO_SESSION_TOKEN = 'token-from-caller'
  process.env.AGENTPROTO_DAEMON_URL = 'http://127.0.0.1:1/'
  try {
    const { ok } = await runTrial(opts(f), fakeEngine({ seen }), () => {})
    assert.equal(ok, true)
    assert.equal(seen[0].AGENTPROTO_SESSION_TOKEN, undefined)
    assert.equal(seen[0].AGENTPROTO_DAEMON_URL, undefined)
    assert.equal(process.env.AGENTPROTO_SESSION_TOKEN, 'token-from-caller')
    assert.equal(process.env.AGENTPROTO_DAEMON_URL, 'http://127.0.0.1:1/')
  } finally {
    delete process.env.AGENTPROTO_SESSION_TOKEN
    delete process.env.AGENTPROTO_DAEMON_URL
  }
})
