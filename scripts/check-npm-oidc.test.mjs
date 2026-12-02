import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  checkJobEnvironment,
  checkNpmVersion,
  checkRepository,
  compareVersions,
  escapePackageName,
  exchangeStatus,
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

test('runChecks: npm refusing some packages is per-package (others still publish), refusing all is fatal', async () => {
  const pkgs = [pkg('@agentproto/cli'), pkg('create-agentproto-app')]
  const some = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: pkgs, fetchImpl: fakeFetch((n) => (n === 'create-agentproto-app' ? 404 : 201)) })
  assert.deepEqual(some.fatal, [])
  assert.equal(some.perPackage.length, 1)
  assert.match(some.perPackage[0], /^create-agentproto-app: npm refused the OIDC token \(HTTP 404\)/)
  const all = await runChecks({ env: GOOD_ENV, npmVersion: '11.15.0', npmrcFiles: [], packages: pkgs, fetchImpl: fakeFetch(() => 401) })
  assert.equal(all.perPackage.length, 2)
  assert.match(all.fatal.join(), /refused the OIDC token for all 2 package/)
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
