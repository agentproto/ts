import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pendingChangesets } from './release-needed.mjs'

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'release-needed-'))
  mkdirSync(join(root, '.changeset'))
  for (const f of files) writeFileSync(join(root, '.changeset', f), '---\n---\n')
  return root
}

test('a repo with only the README and the config has nothing pending', () => {
  const root = repo(['README.md', 'config.json'])
  try {
    assert.deepEqual(pendingChangesets(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every other markdown file in .changeset is a pending changeset', () => {
  const root = repo(['README.md', 'config.json', 'brave-lions-jump.md', 'a-small-fix.md'])
  try {
    assert.deepEqual(pendingChangesets(root), ['a-small-fix.md', 'brave-lions-jump.md'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('no .changeset directory means nothing pending, not a crash', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-needed-'))
  try {
    assert.deepEqual(pendingChangesets(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Release workflow runs its jobs only behind the gate, and skips only on an explicit no', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  // The publish job skips only when the gate succeeded AND said no; a failed gate still publishes.
  assert.match(wf, /\n  publish:\n    name: Publish to npm\n    needs: gate\n(    #.*\n)*    if: \$\{\{ !cancelled\(\) && \(needs\.gate\.result != 'success' \|\| needs\.gate\.outputs\.run == 'true'\) \}\}\n/)
  // The version job runs on a pending changeset, or whenever the gate is unsure.
  assert.match(wf, /\n  version:\n    name: Version Packages PR\n    needs: gate\n(    #.*\n)*    if: \$\{\{ !cancelled\(\) && \(needs\.gate\.result != 'success' \|\| \(needs\.gate\.outputs\.run == 'true' && needs\.gate\.outputs\.changesets != 'false'\)\) \}\}\n/)
  // The gate runs plain node (no pnpm): the package-manager cache must stay off.
  assert.match(wf, /gate:[\s\S]*?actions\/setup-node@v5\n        with:\n          node-version: 22\n(          #.*\n)*          package-manager-cache: false\n/)
  assert.match(wf, /\[ "\$EVENT" != "workflow_dispatch" \] && \[ "\$CHANGESETS" = "false" \] && \[ "\$UNPUBLISHED" = "false" \]/)
})

test('a failing check never skips the release: both checks continue on error and Decide always runs', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.match(wf, /id: changesets\n        continue-on-error: true\n/)
  assert.match(wf, /id: unpublished\n[\s\S]*?continue-on-error: true\n/)
  assert.match(wf, /id: decide\n        if: \$\{\{ always\(\) \}\}\n/)
})

test('only a run with something to publish builds, and no build uses the turbo remote cache', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  // The gate exports its pending-changeset answer to the version job.
  assert.match(wf, /\n      changesets: \$\{\{ steps\.changesets\.outputs\.pending \}\}\n/)
  // The publish job installs and builds only when main carries a version npm
  // lacks and the oidc check left something of it to publish.
  assert.match(wf, /- name: Install dependencies\n        if: \$\{\{ steps\.unpublished\.outputs\.pending == 'true' && steps\.oidc\.outputs\.pending != 'false' \}\}\n/)
  assert.match(wf, /- name: Build all packages\n        if: \$\{\{ steps\.unpublished\.outputs\.pending == 'true' && steps\.oidc\.outputs\.pending != 'false' \}\}\n/)
  // The post-release job builds before packaging the VS Code extension.
  assert.match(wf, /\n  post-release:\n[\s\S]*?- name: Build all packages\n[\s\S]*?- name: Package \+ publish VS Code extension\n/)
  // What ships is built cold: no `pnpm build` step may carry the turbo
  // remote cache env, since a same-repo PR job can write that cache.
  const builds = wf.split('\n      - name: ').filter((step) => /\n        run: (\|\n\s+)?pnpm build\n/.test(step))
  assert.equal(builds.length, 2)
  for (const step of builds) assert.doesNotMatch(step, /TURBO_(?:API|TEAM|TOKEN):/, step.split('\n')[0])
})
