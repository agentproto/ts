#!/usr/bin/env node
/**
 * check-runtime-freeze: ratchet on the shape of packages/runtime/src.
 *
 *   1. The number of flat `.ts` files directly in packages/runtime/src may
 *      not exceed `maxFlatFiles`. New code goes in a subfolder.
 *   2. A non-test, non-generated source file (any depth) over `lineLimit`
 *      lines must be listed in `frozenFiles`, and may not grow past its cap.
 *
 * Baseline: scripts/runtime-freeze-baseline.json. It can only go down: lower
 * the numbers when you shrink or split a file, never raise them. A stale
 * entry (file gone or now under the limit) fails too, so the list shrinks.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const SRC = 'packages/runtime/src'

const isTest = (p) => /\.(test|spec)\.tsx?$/.test(p) || /(^|\/)__tests__\//.test(p)
const isGenerated = (p) => /\.generated\.ts$|\.d\.ts$|(^|\/)(__generated__|generated)\//.test(p)

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') walk(full, out)
    } else if (e.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const lines = (file) => readFileSync(file, 'utf8').split('\n').length - 1

export function check({ baseline, flatCount, sizes }) {
  const errors = []
  if (flatCount > baseline.maxFlatFiles) {
    errors.push(
      `${SRC} has ${flatCount} flat .ts files, the cap is ${baseline.maxFlatFiles}. Put new files in a subfolder.`,
    )
  } else if (flatCount < baseline.maxFlatFiles) {
    errors.push(
      `${SRC} has ${flatCount} flat .ts files: lower maxFlatFiles from ${baseline.maxFlatFiles} to ${flatCount} in the baseline.`,
    )
  }
  const frozen = baseline.frozenFiles
  for (const [file, n] of Object.entries(sizes)) {
    if (n <= baseline.lineLimit) continue
    const cap = frozen[file]
    if (cap === undefined) {
      errors.push(`${file} has ${n} lines (limit ${baseline.lineLimit}) and is not in frozenFiles. Split it.`)
    } else if (n > cap) {
      errors.push(`${file} grew to ${n} lines, its frozen cap is ${cap}.`)
    } else if (n < cap) {
      errors.push(`${file} shrank to ${n} lines: lower its cap from ${cap} to ${n} in the baseline.`)
    }
  }
  for (const file of Object.keys(frozen)) {
    if (!(file in sizes) || sizes[file] <= baseline.lineLimit) {
      errors.push(`${file} is in frozenFiles but is gone or under ${baseline.lineLimit} lines: remove it from the baseline.`)
    }
  }
  return errors
}

export function measure(rootDir = root) {
  const all = walk(join(rootDir, SRC))
  const flat = all.filter((f) => relative(join(rootDir, SRC), f).indexOf('/') === -1)
  const sizes = {}
  for (const f of all) {
    const rel = relative(rootDir, f)
    if (isTest(rel) || isGenerated(rel)) continue
    sizes[rel] = lines(f)
  }
  return { flatCount: flat.length, sizes }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const baseline = JSON.parse(readFileSync(join(root, 'scripts/runtime-freeze-baseline.json'), 'utf8'))
  const errors = check({ baseline, ...measure() })
  if (errors.length) {
    console.error('check-runtime-freeze failed:\n' + errors.map((e) => `  - ${e}`).join('\n'))
    process.exit(1)
  }
  console.log('check-runtime-freeze: ok')
}
