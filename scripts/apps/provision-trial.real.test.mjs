import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { loadRuntime, openRealEngine } from './provision-trial.mjs'

/**
 * The real path of the harness, once: the runtime's own gateway started in this process over a temporary home,
 * `app_provision` and `app_install` called through its HTTP endpoint, with a package made and packed by
 * `@agentproto/app`. The other tests of this folder use a fake engine.
 *
 * It needs `@agentproto/runtime` and `@agentproto/app` built (the CI job that runs the script tests builds the
 * runtime first, which builds its dependencies). Without them it is skipped, except on CI where it fails.
 */
let loaded
let unavailable
try {
  loaded = await loadRuntime()
  await access(loaded.runtimeEntry)
  await access(loaded.appEntry)
} catch (err) {
  unavailable = err instanceof Error ? err.message : String(err)
}
const skip = unavailable !== undefined && !process.env.CI ? `the runtime is not built: ${unavailable}` : false

const APP = '@acme/real-notes'

test('openRealEngine: app_provision and app_install through the real gateway, in a temporary home', { skip, timeout: 120_000 }, async t => {
  assert.equal(unavailable, undefined, 'the runtime and the app package must be built where the script tests run')
  // Under the home folder: the data-location control the real tools apply refuses a temporary folder.
  const base = await realpath(await mkdtemp(join(homedir(), '.provision-trial-real-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const work = join(base, 'work')
  const home = join(work, 'home')
  const user = join(work, 'user')
  await mkdir(home, { recursive: true })
  await mkdir(user, { recursive: true })

  const requireFromRuntime = createRequire(loaded.runtimeEntry)
  const load = async name => import(pathToFileURL(requireFromRuntime.resolve(name)).href)
  const { defineApp, packApp } = await import(pathToFileURL(loaded.appEntry).href)
  const { defineAgent } = await load('@agentproto/agent')
  const { defineWorkflow } = await load('@agentproto/workflow')
  const emit = dir =>
    defineApp({
      id: APP,
      name: 'Real notes',
      version: '1.0.0',
      agents: [{ agent: defineAgent({ schema: 'agent/v1', id: 'scribe', description: 'Writes notes.', model: 'claude-sonnet-5', workflows: [{ ref: 'note' }] }), body: 'Write.' }],
      workflows: [defineWorkflow({ id: 'note', name: 'Note', description: 'Notes.', version: '0.1.0', inputs: {}, outputs: {}, steps: [{ id: 's', kind: 'tool', tool: 'file_read' }] })],
    }).emit(dir)
  const folder = join(base, 'folder')
  await emit(folder)
  const bundle = join(base, 'acme-real-notes-1.0.0.agentapp')
  await packApp({ appDir: folder, out: bundle })

  // The environment points into the temporary home before the runtime is imported, as the script does.
  const env = { AGENTPROTO_HOME: home, AGENTPROTO_APP_DATA_ROOT: join(home, 'app-data'), HOME: user, USERPROFILE: user }
  const saved = {}
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('AGENTPROTO_') && !(k in env)) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  }
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  let engine
  try {
    engine = await openRealEngine({ work }, loaded)
    const provisioned = await engine.provision({ dir: folder, appId: APP })
    assert.equal(provisioned.error, undefined)
    assert.equal(provisioned.appId, APP)
    assert.equal(provisioned.action, 'installed')
    const installed = await engine.installBundle(bundle)
    assert.equal(installed.error, undefined)
  } finally {
    await engine?.close()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  // The registry of the temporary home holds the app, with its folders under the temporary folder.
  const registry = JSON.parse(await readFile(join(home, 'apps.json'), 'utf8'))
  const records = registry.apps.filter(a => a.appId === APP)
  assert.equal(records.length, 1)
  for (const key of ['dir', 'dataDir', 'stateDir']) {
    assert.equal(typeof records[0][key], 'string', `the record has a ${key}`)
    assert.ok(records[0][key] === base || records[0][key].startsWith(base + sep), `${key} (${records[0][key]}) lies under the temporary folder`)
  }
})
