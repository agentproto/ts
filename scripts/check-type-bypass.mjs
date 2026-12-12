#!/usr/bin/env node
/**
 * check-type-bypass: a ratchet on the ways production code switches the type
 * checker off.
 *
 * Counted per workspace package, in production source only (`src/**` of each
 * package under `packages/` and `adapters/`; test files, `__tests__`,
 * fixtures, `.d.ts` and generated files are skipped):
 *   - asUnknownAs    `x as unknown as T`
 *   - explicitAny    the `any` type written in code
 *   - tsIgnore       `@ts-ignore` comments
 *   - tsExpectError  `@ts-expect-error` comments
 *   - tsNoCheck      `@ts-nocheck` comments
 *
 * The committed counts live in `scripts/type-bypass-baseline.json`
 * (`{ "<package dir>": { "<counter>": n } }`, zero counters omitted). The
 * check fails when a counter is above its baseline (a new bypass), and also
 * when it is below it: lower the baseline in the same PR
 * (`node scripts/check-type-bypass.mjs --update`) so the gain cannot be
 * given back later. Nothing is ever fixed by this script.
 *
 * Counting is a small lexer, not a parser: strings, template literal text and
 * comments are masked before matching `as unknown as` and `any`, and the
 * `@ts-*` directives are only read inside comments. A regex literal holding a
 * quote can confuse it; the baseline absorbs that, since it is measured by the
 * same code.
 *
 * Usage:
 *   node scripts/check-type-bypass.mjs [--root <dir>] [--update]
 * Exit: 0 clean, 1 a counter moved away from its baseline.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

import { workspacePackageDirs, isTestPath } from './check-changeset-coverage.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_FILE = 'scripts/type-bypass-baseline.json'
export const COUNTERS = ['asUnknownAs', 'explicitAny', 'tsIgnore', 'tsExpectError', 'tsNoCheck']

const SOURCE = /\.(ts|tsx|mts|cts)$/
const DECLARATION = /\.d\.(ts|mts|cts)$/
const FIXTURE_DIR = /(^|\/)(__fixtures__|__mocks__|fixtures?|test-fixtures)\//
const GENERATED_MARK = /@generated|\bGENERATED\b|auto-?generated|do not edit/i

/** Split source into `code` (strings, templates and comments blanked) and `comments`. */
export function lex(text) {
  let code = ''
  let comments = ''
  let i = 0
  const n = text.length
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  while (i < n) {
    const c = text[i]
    const d = text[i + 1]
    if (c === '/' && d === '/') {
      let j = text.indexOf('\n', i)
      if (j === -1) j = n
      comments += text.slice(i, j) + '\n'
      code += blank(text.slice(i, j))
      i = j
    } else if (c === '/' && d === '*') {
      let j = text.indexOf('*/', i + 2)
      j = j === -1 ? n : j + 2
      comments += text.slice(i, j) + '\n'
      code += blank(text.slice(i, j))
      i = j
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n && text[j] !== c) {
        if (text[j] === '\\') j++
        else if (c !== '`' && text[j] === '\n') break
        j++
      }
      j = Math.min(j + 1, n)
      code += c + blank(text.slice(i + 1, j - 1)) + (j - 1 > i ? c : '')
      i = j
    } else {
      code += c
      i++
    }
  }
  return { code, comments }
}

/** The five counters for one file's text. */
export function countBypasses(text) {
  const { code, comments } = lex(text)
  const count = (re, s) => (s.match(re) ?? []).length
  return {
    asUnknownAs: count(/\bas\s+unknown\s+as\b/g, code),
    explicitAny: count(/(?<![.\w$])any(?![\w$]|\s*[(:])/g, code),
    tsIgnore: count(/@ts-ignore\b/g, comments),
    tsExpectError: count(/@ts-expect-error\b/g, comments),
    tsNoCheck: count(/@ts-nocheck\b/g, comments),
  }
}

/** Is `rel` (path under the package, `src/...`) production source? */
export function isProductionSource(rel, text) {
  if (!SOURCE.test(rel) || DECLARATION.test(rel)) return false
  if (isTestPath(rel) || FIXTURE_DIR.test(rel)) return false
  if (GENERATED_MARK.test(text.split('\n', 12).join('\n'))) return false
  return true
}

function* walk(dir, rel) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    if (e.isDirectory()) yield* walk(join(dir, e.name), `${rel}/${e.name}`)
    else if (e.isFile()) yield `${rel}/${e.name}`
  }
}

/** Counters summed over a package's production `src/`; null when it has none. */
export function scanPackage(root, dir) {
  const src = join(root, dir, 'src')
  if (!existsSync(src)) return null
  const total = Object.fromEntries(COUNTERS.map((k) => [k, 0]))
  for (const rel of walk(src, 'src')) {
    if (!SOURCE.test(rel)) continue
    const text = readFileSync(join(root, dir, rel), 'utf8')
    if (!isProductionSource(rel, text)) continue
    for (const [k, v] of Object.entries(countBypasses(text))) total[k] += v
  }
  return total
}

export function scanAll(root) {
  const out = {}
  for (const { dir } of workspacePackageDirs(root)) {
    const counts = scanPackage(root, dir)
    if (!counts) continue
    const nonZero = Object.fromEntries(Object.entries(counts).filter(([, v]) => v > 0))
    if (Object.keys(nonZero).length) out[dir] = nonZero
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** Differences between measured counts and the baseline, both `{ dir: { counter: n } }`. */
export function compare(measured, baseline) {
  const up = []
  const down = []
  for (const dir of new Set([...Object.keys(measured), ...Object.keys(baseline)])) {
    for (const k of new Set([...Object.keys(measured[dir] ?? {}), ...Object.keys(baseline[dir] ?? {})])) {
      const now = measured[dir]?.[k] ?? 0
      const was = baseline[dir]?.[k] ?? 0
      if (now > was) up.push({ dir, counter: k, was, now })
      else if (now < was) down.push({ dir, counter: k, was, now })
    }
  }
  return { up, down }
}

function main(argv) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx !== -1 ? resolve(argv[rootIdx + 1]) : ROOT
  const file = join(root, BASELINE_FILE)
  const measured = scanAll(root)
  if (argv.includes('--update')) {
    writeFileSync(file, JSON.stringify(measured, null, 2) + '\n')
    console.log(`Wrote ${BASELINE_FILE}.`)
    return 0
  }
  const baseline = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  const { up, down } = compare(measured, baseline)
  for (const r of up) console.log(`✗ ${r.dir}: ${r.counter} rose from ${r.was} to ${r.now}. Remove the new bypass.`)
  for (const r of down) {
    console.log(`✗ ${r.dir}: ${r.counter} fell from ${r.was} to ${r.now}. Lower the baseline: node scripts/check-type-bypass.mjs --update`)
  }
  if (up.length || down.length) return 1
  console.log('Type bypass counts match the baseline.')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)))
}
