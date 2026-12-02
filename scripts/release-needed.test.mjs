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

test('the Release workflow runs its job only behind the gate, and skips only on an explicit no', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  // The release job skips only when the gate succeeded AND said no; a failed gate still releases.
  assert.match(wf, /\n  release:\n    name: Version or publish\n    needs: gate\n(    #.*\n)*    if: \$\{\{ !cancelled\(\) && \(needs\.gate\.result != 'success' \|\| needs\.gate\.outputs\.run == 'true'\) \}\}\n/)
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

test('a version-mode push skips the build, and every build uses the turbo remote cache', async () => {
  const { readFileSync } = await import('node:fs')
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
  // The gate exports its pending-changeset answer to the release job.
  assert.match(wf, /\n      changesets: \$\{\{ steps\.changesets\.outputs\.pending \}\}\n/)
  // The main build is skipped only on an explicit "a changeset is pending" (an
  // empty answer, i.e. a failed check, still builds), unless a backfill is forced.
  assert.match(wf, /- name: Build all packages\n        id: build\n        if: \$\{\{ needs\.gate\.outputs\.changesets != 'true' \|\| inputs\.force_post_release_steps == true \}\}\n/)
  // Anything that publishes or packages after a skipped build builds first.
  assert.match(wf, /id: build-deferred\n        if: \$\{\{ !cancelled\(\) && steps\.unpublished\.outputs\.pending == 'true' && steps\.build\.outcome == 'skipped' \}\}\n[\s\S]*?- name: Publish versions the changesets action skipped\n/)
  assert.match(wf, /- name: Build all packages \(deferred, post-release steps\)\n        if: always\(\) && steps\.build\.outcome == 'skipped'[^\n]*\n[\s\S]*?- name: Package \+ publish VS Code extension\n/)
  // No cold build: every `pnpm build` step carries the turbo remote cache env.
  const builds = wf.split('\n      - name: ').filter((step) => /\n        run: (\|\n\s+)?pnpm build\n/.test(step))
  assert.equal(builds.length, 3)
  for (const step of builds) assert.match(step, /TURBO_API: https:\/\/turbo-cache\.agentik\.net\n/, step.split('\n')[0])
})
