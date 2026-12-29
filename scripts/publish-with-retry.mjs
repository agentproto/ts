#!/usr/bin/env node
// Publish the pending workspace packages in dependency order, wrapping each
// `changeset publish` layer in a bounded retry for transient GitHub-side
// failures.
//
// Why layers: `changeset publish` publishes every unpublished package it finds
// and reports a failure per package without stopping the rest. A refused
// dependency (the OIDC pre-check normally catches it, but token mode or an
// unexpected mid-publish refusal can still happen) used to leave its dependents
// published anyway. The concrete incident: `@agentproto/sdk@0.1.4` failed with
// ENEEDAUTH and `create-agentproto-app@0.6.0` went out after it, although the
// scaffolder generates apps whose `ui/package.json` depends on
// `@agentproto/sdk@^0.1.4`. New users could not install a generated app.
//
// scripts/lib/release-deps.mjs builds the real graph from workspace
// package.json fields plus generated template manifests. Before a layer runs,
// every package in a later layer is marked `private` in the disposable checkout
// (the same mechanism the OIDC exclusion path already uses), so `changeset
// publish` can only publish packages whose dependencies are already live.
// A failed layer stops immediately: later layers (the dependents) are never
// invoked. The temporary flags are restored after each layer so the tag
// reconciler still sees every public package.
//
// On a big release, changesets/action's publish pushes ~100 git tags
// back-to-back, and GitHub's ref-write path has answered HTTP 429 mid-burst
// (2026-09-29, run 36603549866): the step failed, the reconcile-release-tags.mjs
// step repaired the missing tags on the next run, but the "Version or publish"
// step itself stayed red. Retrying is safe here because `changeset publish` is
// idempotent — it skips versions already on npm — and the reconcile step
// repairs tags, so a re-run converges instead of double-publishing.
//
// Non-transient failures exit immediately with the original exit code —
// except one: a run whose ONLY failures are npm refusing a version that is
// already there (E409 "Cannot publish over previously staged version", E403
// "cannot publish over the previously published version"). That's the
// registry's read-after-write lag making `changeset publish` think a version
// it just published is missing (release run 37863877434, 2026-10-09: 58
// packages, all live). Nothing is left to publish, so it counts as success.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { planPublishLayers } from './lib/release-deps.mjs'
import { ROOT as REPO_ROOT, workspacePackageDirs } from './lib/workspace.mjs'

const TRANSIENT_SIGNATURES = [
  'HTTP 429',
  'fatal error in commit_refs',
  'remote rejected',
  'unexpected disconnect while reading sideband packet',
]

export function classifyFailure(output) {
  if (output == null) return 'non-transient'
  const text = String(output)
  return TRANSIENT_SIGNATURES.some((sig) => text.includes(sig))
    ? 'transient'
    : 'non-transient'
}

/** `changeset publish` reports each failed package as
 *  "an error occurred while publishing <name>: <reason>". */
const PUBLISH_ERROR = /an error occurred while publishing (\S+?):\s*(.*)/g
const ALREADY_PUBLISHED = /E409|EPUBLISHCONFLICT|cannot publish over (the )?previously (staged|published) version/i

/** The packages a failed run refused ONLY because the version already exists
 *  on npm — or null when any package failed for another reason, or no
 *  per-package failure was reported at all. */
export function alreadyPublishedOnly(output) {
  if (output == null) return null
  const names = new Set()
  for (const m of String(output).matchAll(PUBLISH_ERROR)) {
    if (!ALREADY_PUBLISHED.test(m[2])) return null
    names.add(m[1])
  }
  return names.size > 0 ? [...names] : null
}

/** Package names from `name@version` lines (the pending list format). */
export function parsePackageNames(text) {
  const names = new Set()
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.lastIndexOf('@')
    const name = at > 0 ? line.slice(0, at) : line
    if (name) names.add(name)
  }
  return [...names]
}

const ATTEMPTS = 3
const BACKOFF_MS = [10_000, 30_000]

function defaultRun({ command, env }) {
  const result = spawnSync(command, {
    shell: true,
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
    env,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

async function runCommandWithRetry({
  command,
  attempts = ATTEMPTS,
  backoffMs = BACKOFF_MS,
  env = process.env,
  log = console.error,
  run = defaultRun,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    log(`[publish-with-retry] attempt ${attempt}/${attempts}: ${command}`)
    const result = run({
      command,
      env: { ...env, PUBLISH_WITH_RETRY_ATTEMPT: String(attempt) },
    })
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    if (result.status === 0) {
      log(`[publish-with-retry] attempt ${attempt}/${attempts} succeeded`)
      return 0
    }
    const already = alreadyPublishedOnly(output)
    if (already) {
      log(`[publish-with-retry] every failure is an already-published version (${already.length} package(s): ${already.join(', ')}) — nothing left to publish, treating as success`)
      return 0
    }
    if (attempt === attempts) {
      log(`[publish-with-retry] attempt ${attempt}/${attempts} failed (exit ${result.status}) — giving up`)
      return result.status ?? 1
    }
    if (classifyFailure(output) !== 'transient') {
      log(`[publish-with-retry] failure does not look transient — not retrying (exit ${result.status})`)
      return result.status ?? 1
    }
    const wait = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1]
    log(`[publish-with-retry] transient failure (exit ${result.status}) — retrying in ${wait / 1000}s`)
    await sleep(wait)
  }
  return 1
}

/**
 * Hides packages in later layers by setting `private: true` in their
 * package.json for the duration of one publish command, restoring exact file
 * contents afterwards (including after a failure).
 */
async function withHiddenPackages(root, entries, fn) {
  const saved = []
  try {
    for (const entry of entries) {
      const file = join(root, entry.dir, 'package.json')
      const original = readFileSync(file, 'utf8')
      const json = JSON.parse(original)
      if (json.private === true) continue
      saved.push([file, original])
      json.private = true
      writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
    }
    return await fn()
  } finally {
    for (const [file, original] of saved.reverse()) writeFileSync(file, original)
  }
}

function publicPackages(root) {
  return workspacePackageDirs(root)
    .map(({ dir, pkg }) => ({
      dir,
      pkg,
      name: pkg.name,
      version: pkg.version,
      private: pkg.private === true,
    }))
    .filter((entry) => entry.name && entry.version && entry.private !== true)
}

/**
 * Build once, then publish pending packages in dependency layers. Packages in
 * later layers are hidden while an earlier layer runs; a failed layer returns
 * its exit code without invoking any dependent layer.
 */
export async function runStagedPublish({
  root = REPO_ROOT,
  packagesFile = process.env.PENDING_FILE,
  buildCommand = 'pnpm build',
  publishCommand = 'pnpm changeset publish',
  attempts = ATTEMPTS,
  backoffMs = BACKOFF_MS,
  env = process.env,
  log = console.error,
  run = defaultRun,
  sleep,
} = {}) {
  const packages = publicPackages(root)
  let requested = null
  if (packagesFile && existsSync(packagesFile)) {
    requested = new Set(parsePackageNames(readFileSync(packagesFile, 'utf8')))
  }
  const pending = new Set(
    packages
      .filter((entry) => !requested || requested.has(entry.name))
      .map((entry) => entry.name),
  )
  if (pending.size === 0) {
    log('[publish-with-retry] no pending packages to publish')
    return 0
  }

  const layers = planPublishLayers(packages, { root, pending })
  log(`[publish-with-retry] ${pending.size} pending package(s) in ${layers.length} dependency layer(s)`)

  if (buildCommand) {
    log(`[publish-with-retry] building once: ${buildCommand}`)
    const built = run({ command: buildCommand, env })
    if ((built.status ?? 1) !== 0) {
      log(`[publish-with-retry] build failed (exit ${built.status ?? 1}) — nothing published`)
      return built.status ?? 1
    }
  }

  const byName = new Map(packages.map((entry) => [entry.name, entry]))
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]
    const dependents = layers.slice(i + 1).flat()
    const hidden = dependents.map((name) => byName.get(name)).filter(Boolean)
    log(`[publish-with-retry] layer ${i + 1}/${layers.length}: ${layer.join(', ')}`)
    const status = await withHiddenPackages(root, hidden, () =>
      runCommandWithRetry({
        command: publishCommand,
        attempts,
        backoffMs,
        env,
        log,
        run,
        sleep,
      }),
    )
    if (status !== 0) {
      log(
        `[publish-with-retry] layer ${i + 1} failed (exit ${status}) — stopping before dependent package(s): ${dependents.join(', ') || 'none'}`,
      )
      return status
    }
  }
  log('[publish-with-retry] all dependency layers published')
  return 0
}

/**
 * Legacy single-command retry (or the staged publisher when no explicit
 * `command` is passed, which is what the CLI and Release workflow use).
 */
export async function runPublish(options = {}) {
  if (options.command !== undefined) return runCommandWithRetry(options)
  return runStagedPublish(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const fileIdx = args.indexOf('--packages-file')
  const packagesFile = fileIdx >= 0 ? args[fileIdx + 1] : process.env.PENDING_FILE
  process.exit(await runPublish({ packagesFile }))
}
