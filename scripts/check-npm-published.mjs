#!/usr/bin/env node
/**
 * Post-publish check for the Release workflow's publish job: every version the
 * run had to publish (the `name@version` list written before publishing by
 * list-unpublished-packages.mjs) must now be on npm, and with
 * --require-provenance must carry a provenance attestation.
 *
 * Why: a credential npm refuses (an expired NPM_TOKEN, a missing or expired
 * trusted publisher, a token that does not cover an unscoped name) used to
 * surface as a scatter of per-package E404/E403 lines, and a partial release
 * looked like a flaky step. This names every version that did not make it.
 *
 * The registry can take minutes to show a fresh version, so a missing version
 * is re-checked for a few rounds before it counts. An answer that is neither
 * yes nor no (network, 5xx) is a warning, never a failure.
 *
 * Usage:
 *   node scripts/check-npm-published.mjs --packages-file <file> [--require-provenance]
 *
 * Exit 1 when a version is missing, or lacks provenance with
 * --require-provenance. Exit 0 with an empty or absent list.
 */
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const REGISTRY = 'https://registry.npmjs.org'
const ROUNDS = 6
const WAIT_MS = 30_000
const CONCURRENCY = 8

/** [{ name, version }] from `name@version` lines; scoped names keep their @. */
export function parseVersionList(text) {
  const out = []
  const seen = new Set()
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.lastIndexOf('@')
    if (at <= 0) continue
    const key = line
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name: line.slice(0, at), version: line.slice(at + 1) })
  }
  return out
}

function escapeName(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name
}

/** { state: 'published' | 'missing' | 'unknown', provenance: boolean | null }. Never throws. */
export async function versionState({ name, version }, fetchImpl = fetch, registry = REGISTRY) {
  try {
    const res = await fetchImpl(`${registry}/${escapeName(name)}/${encodeURIComponent(version)}`, {
      headers: { Accept: 'application/json' },
    })
    if (res.status === 404) return { state: 'missing', provenance: null }
    if (res.status !== 200) return { state: 'unknown', provenance: null, detail: `HTTP ${res.status}` }
    const manifest = await res.json()
    return { state: 'published', provenance: Boolean(manifest?.dist?.attestations?.provenance) }
  } catch (err) {
    return { state: 'unknown', provenance: null, detail: String(err?.message ?? err) }
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i])
      }
    }),
  )
  return out
}

/**
 * Checks `versions`, re-checking the missing ones for `rounds` rounds.
 * Returns { missing, noProvenance, unknown } (arrays of `name@version`).
 */
export async function checkPublished(
  versions,
  { fetchImpl = fetch, rounds = ROUNDS, waitMs = WAIT_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.error } = {},
) {
  const states = new Map()
  let todo = versions
  for (let round = 1; round <= rounds && todo.length > 0; round++) {
    if (round > 1) {
      log(`[check-npm-published] ${todo.length} version(s) not visible yet, re-checking in ${Math.round(waitMs / 1000)}s (round ${round}/${rounds})`)
      await sleep(waitMs)
    }
    const results = await mapLimit(todo, CONCURRENCY, (v) => versionState(v, fetchImpl))
    todo.forEach((v, i) => states.set(`${v.name}@${v.version}`, results[i]))
    todo = todo.filter((v, i) => results[i].state === 'missing')
  }
  const missing = []
  const noProvenance = []
  const unknown = []
  for (const [key, s] of states) {
    if (s.state === 'missing') missing.push(key)
    else if (s.state === 'unknown') unknown.push(`${key} (${s.detail})`)
    else if (s.provenance === false) noProvenance.push(key)
  }
  return { missing, noProvenance, unknown }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const fileIdx = args.indexOf('--packages-file')
  const file = fileIdx >= 0 ? args[fileIdx + 1] : null
  const versions = file && existsSync(file) ? parseVersionList(readFileSync(file, 'utf8')) : []
  if (versions.length === 0) {
    console.error('[check-npm-published] nothing this run had to publish')
    process.exit(0)
  }
  const requireProvenance = args.includes('--require-provenance')
  const { missing, noProvenance, unknown } = await checkPublished(versions)
  for (const key of unknown) console.log(`::warning::could not confirm ${key} on npm`)
  for (const key of missing) {
    console.log(`::error::${key} is not on npm after the publish. Look for its E403/E404/ENEEDAUTH above: an expired or refused credential, or a name never published.`)
  }
  if (requireProvenance) {
    for (const key of noProvenance) console.log(`::error::${key} was published without a provenance attestation`)
  }
  console.error(
    `[check-npm-published] ${versions.length} version(s): ${missing.length} missing, ${noProvenance.length} without provenance, ${unknown.length} unconfirmed`,
  )
  process.exit(missing.length > 0 || (requireProvenance && noProvenance.length > 0) ? 1 : 0)
}
