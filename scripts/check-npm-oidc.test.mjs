import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  checkJobEnvironment,
  checkNpmVersion,
  checkRepository,
  compareVersions,
  escapePackageName,
  exchangeStatus,
  excludeWithDependents,
  filterPackageList,
  formatExclusionSummary,
  markPrivate,
  findStoredTokens,
  normalizeRepositoryUrl,
  parsePackageList,
  runChecks,
} from './check-npm-oidc.mjs'

const GOOD_ENV = {
  GITHUB_ACTIONS: 'true',
  RUNNER_ENVIRONMENT: 'github-hosted',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/x?api-version=2',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
}

const pkg = (name, extra = {}) => ({
  name,
  dir: `packages/${name.split('/').pop()}`,
  pkg: {
    name,
    version: '1.0.0',
    repository: { type: 'git', url: 'git+https://github.com/agentproto/ts.git', directory: `packages/${name.split('/').pop()}` },
    ...extra,
  },
})

/** A fetch that answers the GitHub token request and then `exchange(name)`. */
function fakeFetch(exchange, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, init })
    if (url.startsWith('https://token.actions.example/')) {
      return { ok: true, status: 200, json: async () => ({ value: 'gh-oidc-jwt' }) }
    }
    const name = decodeURIComponent(url.split('/exchange/package/')[1])
    const status = exchange(name)
    if (status instanceof Error) throw status
    return { ok: status < 300, status, json: async () => ({}) }
  }
}

test('compareVersions orders x.y.z numerically', () => {
  assert.equal(compareVersions('11.15.0', '11.15.0'), 0)
  assert.equal(compareVersions('11.6.2', '11.15.0'), -1)
  assert.equal(compareVersions('12.0.1', '11.15.0'), 1)
  assert.equal(compareVersions('10.9.4', '11.15.0'), -1)
})

test('checkJobEnvironment: a self-hosted runner or a missing id-token permission is fatal', () => {
  assert.deepEqual(checkJobEnvironment(GOOD_ENV), [])
  assert.match(checkJobEnvironment({ ...GOOD_ENV, RUNNER_ENVIRONMENT: 'self-hosted' }).join(), /not "github-hosted"/)
  assert.match(checkJobEnvironment({ ...GOOD_ENV, ACTIONS_ID_TOKEN_REQUEST_URL: '' }).join(), /id-token: write/)
  assert.match(checkJobEnvironment({}).join(), /not running in GitHub Actions/)
})

test('checkNpmVersion: Node 22 bundled npm 10 is refused, 11.15+ passes', () => {
  assert.equal(checkNpmVersion('10.9.4').length, 1)
  assert.equal(checkNpmVersion('11.5.1').length, 1)
  assert.deepEqual(checkNpmVersion('11.15.0'), [])
  assert.equal(checkNpmVersion('').length, 1)
})

test('findStoredTokens: env tokens and literal .npmrc tokens count, an unset ${VAR} reference does not', () => {
  assert.deepEqual(findStoredTokens({}, []), [])
  assert.deepEqual(findStoredTokens({ NODE_AUTH_TOKEN: 'x' }, []), ['environment variable NODE_AUTH_TOKEN'])
  // What actions/setup-node writes with registry-url, NODE_AUTH_TOKEN unset: harmless.
  const setupNode = '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=true\n'
  assert.deepEqual(findStoredTokens({}, [['~/.npmrc', setupNode]]), [])
  assert.equal(findStoredTokens({ NODE_AUTH_TOKEN: 'npm_x' }, [['~/.npmrc', setupNode]]).length, 2)
  assert.deepEqual(findStoredTokens({}, [['.npmrc', '//registry.npmjs.org/:_authToken=npm_literal\n']]), ['.npmrc: //registry.npmjs.org/:_authToken'])
  assert.deepEqual(findStoredTokens({}, [['.npmrc', '# //registry.npmjs.org/:_authToken=npm_literal\n']]), [])
})

test('normalizeRepositoryUrl / checkRepository: the URL must point at agentproto/ts, directory at the package', () => {
  for (const url of ['git+https://github.com/agentproto/ts.git', 'https://github.com/agentproto/ts', 'git@github.com:agentproto/ts.git', 'https://github.com/AgentProto/ts/']) {
    assert.equal(normalizeRepositoryUrl(url), 'github.com/agentproto/ts', url)
  }
  const ok = pkg('@agentproto/cli')
  assert.equal(checkRepository(ok.pkg, ok.dir), null)
  assert.match(checkRepository({ name: 'x' }, 'packages/x'), /no repository\.url/)
  assert.match(checkRepository({ name: 'x', repository: 'https://github.com/someone/fork' }, 'packages/x'), /expected https:\/\/github\.com\/agentproto\/ts/)
  assert.match(checkRepository({ ...ok.pkg, repository: { ...ok.pkg.repository, directory: 'packages/other' } }, ok.dir), /repository\.directory/)
})

test('parsePackageList: name@version lines, scoped names kept whole', () => {
  assert.deepEqual(parsePackageList('@agentproto/cli@1.41.0\ncreate-agentproto-app@0.3.13\n\n@agentproto/cli@1.41.0\n'), ['@agentproto/cli', 'create-agentproto-app'])
  assert.equal(escapePackageName('@agentproto/cli'), '@agentproto%2fcli')
  assert.equal(escapePackageName('create-agentproto-app'), 'create-agentproto-app')
})

test('exchangeStatus: 2xx ok, 4xx refused, 5xx and network errors unknown', async () => {
  assert.equal((await exchangeStatus('a', 't', fakeFetch(() => 201))).result, 'ok')
  for (const s of [400, 401, 403, 404, 422]) assert.equal((await exchangeStatus('a', 't', fakeFetch(() => s))).result, 'refused', String(s))
  assert.equal((await exchangeStatus('a', 't', fakeFetch(() => 503))).result, 'unknown')
  assert.equal((await exchangeStatus('a', 't', fakeFetch(() => new Error('offline')))).result, 'unknown')
})

test('runChecks: exchanges the GitHub OIDC token per package, POSTing to npm with the right audience', async () => {
  const calls = []
  const res = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: [pkg('@agentproto/cli')], fetchImpl: fakeFetch(() => 201, calls) })
  assert.deepEqual(res, { fatal: [], perPackage: [], warnings: [] })
  assert.match(calls[0].url, /audience=npm%3Aregistry\.npmjs\.org/)
  assert.equal(calls[1].url, 'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@agentproto%2fcli')
  assert.equal(calls[1].init.method, 'POST')
  assert.equal(calls[1].init.headers.Authorization, 'Bearer gh-oidc-jwt')
})

test('runChecks: npm refusing any pending package is blocking before anything publishes', async () => {
  const pkgs = [pkg('@agentproto/cli'), pkg('create-agentproto-app')]
  const some = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: pkgs, fetchImpl: fakeFetch((n) => (n === 'create-agentproto-app' ? 404 : 201)) })
  assert.equal(some.fatal.length, 1)
  assert.match(some.fatal[0], /^create-agentproto-app: npm refused the OIDC token \(HTTP 404\)/)
  assert.deepEqual(some.perPackage, [])
  const all = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: pkgs, fetchImpl: fakeFetch(() => 401) })
  assert.equal(all.fatal.filter((m) => /npm refused the OIDC token \(HTTP 401\)/.test(m)).length, 2)
  assert.match(all.fatal.join(), /refused the OIDC token for all 2 package/)
})

test('runChecks: a repository.url mismatch is blocking before any exchange', async () => {
  const calls = []
  const bad = pkg('@agentproto/cli', { repository: { type: 'git', url: 'https://github.com/someone/fork' } })
  const res = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: [bad], fetchImpl: fakeFetch(() => 201, calls) })
  assert.match(res.fatal.join(), /repository\.url/)
  assert.deepEqual(res.perPackage, [])
  assert.equal(calls.length, 0)
})

test('runChecks --exclude-new-names: repository mismatch on an excluded package does not block', async () => {
  const badNew = pkg('@agentproto/accounts', { repository: { type: 'git', url: 'https://github.com/someone/fork' } })
  const res = await runChecks({
    env: GOOD_ENV,
    npmVersion: '11.15.0',
    npmrcFiles: [],
    packages: [badNew],
    excludeNewNames: true,
    fetchImpl: registryFetch(() => 404, () => 404),
  })
  assert.deepEqual(res.fatal, [])
  assert.deepEqual(res.excluded, [{ name: '@agentproto/accounts', version: '1.0.0', blockedBy: null }])
})

test('runChecks: a stored token is fatal and stops before any exchange', async () => {
  const calls = []
  const res = await runChecks({ env: { ...GOOD_ENV, NODE_AUTH_TOKEN: 'npm_x' }, npmVersion: '11.15.0', npmrcFiles: [], packages: [pkg('a')], fetchImpl: fakeFetch(() => 201, calls) })
  assert.match(res.fatal.join(), /stored npm token is configured \(environment variable NODE_AUTH_TOKEN\)/)
  assert.equal(calls.length, 0)
})

test('runChecks: an unclear exchange answer is only a warning', async () => {
  const res = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: [pkg('a')], fetchImpl: fakeFetch(() => 502) })
  assert.deepEqual(res.fatal, [])
  assert.deepEqual(res.perPackage, [])
  assert.equal(res.warnings.length, 1)
})

/** fakeFetch plus the registry's package document: `doc(name)` is its HTTP status. */
function registryFetch(doc, exchange, calls = []) {
  const inner = fakeFetch(exchange, calls)
  return async (url, init = {}) => {
    if (url.startsWith('https://registry.npmjs.org/') && !url.includes('/-/npm/v1/oidc/')) {
      calls.push({ url, init })
      const status = doc(decodeURIComponent(url.slice('https://registry.npmjs.org/'.length)))
      return { ok: status < 300, status, json: async () => ({}) }
    }
    return inner(url, init)
  }
}

test('runChecks --exclude-new-names: a never-published name alone in the batch is left out, not fatal', async () => {
  // Release runs 48919374252 and 48923994349: @agentproto/accounts was the
  // only pending package, its exchange answered 404, the run went red.
  const calls = []
  const res = await runChecks({
    env: GOOD_ENV,
    npmVersion: '11.15.0',
    npmrcFiles: [],
    packages: [pkg('@agentproto/accounts')],
    excludeNewNames: true,
    fetchImpl: registryFetch(() => 404, () => 404, calls),
  })
  assert.deepEqual(res.fatal, [])
  assert.deepEqual(res.perPackage, [])
  assert.deepEqual(res.excluded, [{ name: '@agentproto/accounts', version: '1.0.0', blockedBy: null }])
  assert.ok(!calls.some((c) => c.url.includes('/oidc/token/exchange/')), 'no exchange for an excluded package')
})

test('runChecks --exclude-new-names: dependents of a new name are left out too, the rest is exchanged and publishes', async () => {
  const calls = []
  const packages = [
    pkg('@agentproto/accounts'),
    pkg('@agentproto/runtime', { dependencies: { '@agentproto/accounts': 'workspace:*' } }),
    pkg('@agentproto/cli', { peerDependencies: { '@agentproto/runtime': 'workspace:*' } }),
    pkg('@agentproto/tools', { devDependencies: { '@agentproto/accounts': 'workspace:*' } }),
  ]
  const res = await runChecks({
    env: GOOD_ENV,
    npmVersion: '11.15.0',
    npmrcFiles: [],
    packages,
    excludeNewNames: true,
    fetchImpl: registryFetch((n) => (n === '@agentproto/accounts' ? 404 : 200), (n) => (n === '@agentproto/accounts' ? 404 : 201), calls),
  })
  assert.deepEqual(res.fatal, [])
  assert.deepEqual(res.perPackage, [])
  assert.deepEqual(res.excluded, [
    { name: '@agentproto/accounts', version: '1.0.0', blockedBy: null },
    { name: '@agentproto/cli', version: '1.0.0', blockedBy: '@agentproto/runtime' },
    { name: '@agentproto/runtime', version: '1.0.0', blockedBy: '@agentproto/accounts' },
  ])
  const exchanged = calls.filter((c) => c.url.includes('/oidc/token/exchange/')).map((c) => decodeURIComponent(c.url.split('/package/')[1]))
  assert.deepEqual(exchanged, ['@agentproto/tools'])
})

test('runChecks --exclude-new-names: an unclear registry answer keeps the package, a known name refused by npm stays fatal', async () => {
  const unclear = await runChecks({
    env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: [pkg('a')], excludeNewNames: true,
    fetchImpl: registryFetch(() => 503, () => 201),
  })
  assert.deepEqual(unclear, { fatal: [], perPackage: [], warnings: [], excluded: [] })
  const known = await runChecks({
    env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: [pkg('a')], excludeNewNames: true,
    fetchImpl: registryFetch(() => 200, () => 404),
  })
  assert.deepEqual(known.excluded, [])
  assert.match(known.fatal.join(), /refused the OIDC token for all 1 package/)
})

test('excludeWithDependents: follows a generated template dependency too', () => {
  const root = mkdtempSync(join(tmpdir(), 'oidc-template-'))
  const templateDir = join(root, 'packages', 'create-agentproto-app', 'templates', 'react-ts', 'ui')
  mkdirSync(templateDir, { recursive: true })
  writeFileSync(join(templateDir, 'package.json'), JSON.stringify({ name: '__APP_SLUG__-ui', dependencies: { '@agentproto/sdk': '^__SDK_VERSION__' } }))
  const packages = [pkg('@agentproto/sdk'), pkg('create-agentproto-app')]
  assert.deepEqual(
    excludeWithDependents(packages, new Set(['@agentproto/sdk']), { root }).map((e) => [e.name, e.blockedBy]),
    [['@agentproto/sdk', null], ['create-agentproto-app', '@agentproto/sdk']],
  )
})

test('runChecks --exclude-new-names: a template dependency on a new name excludes its publisher too', async () => {
  const root = mkdtempSync(join(tmpdir(), 'oidc-template-check-'))
  const templateDir = join(root, 'packages', 'create-agentproto-app', 'templates', 'react-ts', 'ui')
  mkdirSync(templateDir, { recursive: true })
  writeFileSync(join(templateDir, 'package.json'), JSON.stringify({ dependencies: { '@agentproto/sdk': '^__SDK_VERSION__' } }))
  const calls = []
  const res = await runChecks({
    env: GOOD_ENV,
    npmVersion: '11.15.0',
    npmrcFiles: [],
    packages: [pkg('@agentproto/sdk'), pkg('create-agentproto-app')],
    excludeNewNames: true,
    root,
    fetchImpl: registryFetch((n) => (n === '@agentproto/sdk' ? 404 : 200), () => 201, calls),
  })
  assert.deepEqual(res.fatal, [])
  assert.deepEqual(res.excluded, [
    { name: '@agentproto/sdk', version: '1.0.0', blockedBy: null },
    { name: 'create-agentproto-app', version: '1.0.0', blockedBy: '@agentproto/sdk' },
  ])
  assert.ok(!calls.some((c) => c.url.includes('/oidc/token/exchange/')), 'nothing left to exchange')
})

test('excludeWithDependents: transitive through dependencies, optional and peer, never devDependencies', () => {
  const packages = [
    pkg('n'),
    pkg('a', { optionalDependencies: { n: '1' } }),
    pkg('b', { dependencies: { a: '1' } }),
    pkg('d', { devDependencies: { n: '1' } }),
  ]
  assert.deepEqual(excludeWithDependents(packages, new Set(['n'])).map((e) => [e.name, e.blockedBy]), [['a', 'n'], ['b', 'a'], ['n', null]])
  assert.deepEqual(excludeWithDependents(packages, new Set()), [])
})

test('filterPackageList drops the excluded name@version lines and keeps the rest', () => {
  const text = '@agentproto/accounts@0.1.0\n@agentproto/cli@2.0.0\nplain@1.0.0\n'
  assert.equal(filterPackageList(text, ['@agentproto/accounts', 'plain']), '@agentproto/cli@2.0.0\n')
})

test('formatExclusionSummary names each package, why, and the commands that unblock it', () => {
  assert.equal(formatExclusionSummary([]), '')
  const md = formatExclusionSummary([
    { name: '@agentproto/accounts', version: '0.1.0', blockedBy: null },
    { name: '@agentproto/runtime', version: '6.16.0', blockedBy: '@agentproto/accounts' },
  ])
  assert.match(md, /`@agentproto\/accounts@0\.1\.0` \| never published on npm/)
  assert.match(md, /`@agentproto\/runtime@6\.16\.0` \| depends on `@agentproto\/accounts`/)
  assert.match(md, /npm-trust-setup\.mjs --apply --only @agentproto\/accounts`/)
  assert.doesNotMatch(md, /--only @agentproto\/runtime/)
})

test('markPrivate sets private: true on the named packages only', () => {
  const root = mkdtempSync(join(tmpdir(), 'oidc-mark-'))
  for (const d of ['a', 'b']) {
    mkdirSync(join(root, 'packages', d), { recursive: true })
    writeFileSync(join(root, 'packages', d, 'package.json'), JSON.stringify({ name: d, version: '1.0.0' }))
  }
  markPrivate({ root, dirs: new Map([['a', 'packages/a'], ['b', 'packages/b']]), names: ['a'] })
  assert.equal(JSON.parse(readFileSync(join(root, 'packages/a/package.json'), 'utf8')).private, true)
  assert.equal(JSON.parse(readFileSync(join(root, 'packages/b/package.json'), 'utf8')).private, undefined)
  assert.throws(() => markPrivate({ root, dirs: new Map(), names: ['zzz'] }), /not a public workspace package/)
})
