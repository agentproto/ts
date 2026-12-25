/**
 * Release propagation for bundled packages.
 *
 * A public package can bundle other PUBLIC packages (tsup `noExternal`: the
 * SDK inlines every `@agentproto/*` module, the CLI inlines the runtime). It
 * lists them in `devDependencies`, and changesets does not propagate a bump
 * through `devDependencies`: a fix released in a bundled package would never
 * reach the users of the bundler. `scripts/lib/bundle-owners.mjs` covers the
 * private half of that (private package -> public owners); this file covers
 * the public half, at version time (`scripts/version-packages.mjs`).
 *
 * Rule: a pending changeset bumps D, a public package P bundles D, and P has
 * no pending changeset of its own -> a generated changeset bumps P. Repeated
 * until nothing changes (P may itself be bundled by Q).
 *   - bump: patch; minor when a bundled package gets a major (a bundler that
 *     takes a breaking change must not look like a bug fix);
 *   - the SDK inlines a public package together with that package's own
 *     `@agentproto/*` imports, so the walk keeps going through every bundled
 *     public package and stops only at one that stays external. This
 *     over-approximates (a bundled package's edge that is imported lazily or
 *     only for types still counts): one extra patch is cheaper than a stranded
 *     fix, the same trade as `bundle-owners.mjs`;
 *   - bundling is read from each package's tsup config (`noExternal`), not from
 *     devDependencies alone: a public package listed in devDependencies only
 *     for its tests bundles nothing. A config that cannot be read reliably
 *     (`noExternal` built from a variable or a spread) falls back to
 *     `FALLBACK_BUNDLERS`;
 *   - a package that bakes another package's version into its build
 *     (`VERSION_BAKERS`) is patched when that package gets a breaking range
 *     change, because `^0.1.x` does not accept `0.2.0`.
 *
 * Pure: takes parsed package.json files, tsup config sources and changeset
 * markdown, returns the changeset to write. Never reads disk.
 */

import { NON_BUNDLED } from './bundle-owners.mjs'

/** Bundlers used when a tsup config cannot be read: they bundle everything. */
export const FALLBACK_BUNDLERS = ['@agentproto/sdk']

/** `{ baker: bundler }`: `baker` writes `^<bundler version>` into its output. */
export const VERSION_BAKERS = { 'create-agentproto-app': '@agentproto/sdk' }

const RANK = { patch: 1, minor: 2, major: 3 }
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

/**
 * Index just after `key:` in code, never in a comment, string, template or
 * regex literal (a banner may mention `noExternal:`); -1 when absent.
 */
function findKey(source, key) {
  let prev = '' // last significant character, to tell a regex from a division
  for (let i = 0; i < source.length; ) {
    const c = source[i]
    const skipPast = (token, from, width) => {
      const end = source.indexOf(token, from)
      i = end < 0 ? source.length : end + width
    }
    if (c === '/' && source[i + 1] === '/') skipPast('\n', i, 0)
    else if (c === '/' && source[i + 1] === '*') skipPast('*/', i + 2, 2)
    else if (c === '"' || c === "'" || c === '`' || (c === '/' && /^[(,=:[{!&|?;]?$/.test(prev))) {
      let inClass = false
      for (i++; i < source.length && !(source[i] === c && !inClass) && !(c !== '`' && source[i] === '\n'); i++) {
        if (source[i] === '\\') i++
        else if (c === '/') inClass = source[i] === '[' ? true : source[i] === ']' ? false : inClass
      }
      i++
      prev = c
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i
      while (j < source.length && /[\w$]/.test(source[j])) j++
      const m = /^\s*:\s*/.exec(source.slice(j))
      if (source.slice(i, j) === key && m && prev !== '.') return j + m[0].length
      prev = 'a'
      i = j
    } else {
      if (!/\s/.test(c)) prev = c
      i++
    }
  }
  return -1
}

/**
 * What a tsup config bundles: `{ reliable, matchers }` where `matchers` is a
 * list of `(name) => boolean`. Reads the `noExternal` array literal (strings
 * and regex literals); anything else inside it (identifier, spread, call) or
 * a non-array value makes the result unreliable. No `noExternal` bundles
 * nothing.
 */
export function parseNoExternal(source) {
  let i = findKey(source, 'noExternal')
  if (i < 0) return { reliable: true, matchers: [] }
  if (source[i] !== '[') return { reliable: false, matchers: [] }
  i++
  const matchers = []
  const unreliable = { reliable: false, matchers: [] }
  for (;;) {
    while (i < source.length && /[\s,]/.test(source[i])) i++
    if (i >= source.length) return unreliable
    const c = source[i]
    if (c === ']') return { reliable: true, matchers }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end < 0) return unreliable
      i = end + 2
    } else if (c === '"' || c === "'") {
      let j = i + 1
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1
      if (source[j] !== c) return unreliable
      const text = source.slice(i + 1, j)
      matchers.push((name) => name === text || name.startsWith(`${text}/`) || text.startsWith(`${name}/`))
      i = j + 1
    } else if (c === '/') {
      let j = i + 1
      let inClass = false
      while (j < source.length && source[j] !== '\n') {
        if (source[j] === '\\') j += 2
        else if (source[j] === '[') (inClass = true), j++
        else if (source[j] === ']') (inClass = false), j++
        else if (source[j] === '/' && !inClass) break
        else j++
      }
      if (source[j] !== '/') return unreliable
      const flags = /^[a-z]*/.exec(source.slice(j + 1))[0]
      let re
      try {
        re = new RegExp(source.slice(i + 1, j), flags.replace(/[gy]/g, ''))
      } catch {
        return unreliable
      }
      matchers.push((name) => re.test(name))
      i = j + 1 + flags.length
    } else {
      return unreliable
    }
  }
}

function names(pkg, fields) {
  return Object.keys(pkg ? fields.reduce((acc, f) => ({ ...acc, ...(pkg[f] ?? {}) }), {}) : {})
}

/**
 * `Map<bundler, Set<bundled>>`: for each public package, the public packages
 * it really bundles. Candidates are what its `devDependencies` name, then
 * everything reachable through runtime edges. The walk goes through private
 * packages and through every public package that `noExternal` matches (it is
 * inlined, and so is what it imports); it stops at a package that stays
 * external, and at the bundler's own installed dependencies (changesets
 * already propagates those). A candidate counts only when the bundler's tsup
 * config
 * names it in `noExternal`.
 *
 * @param {Array<object>} pkgs every workspace package.json
 * @param {Map<string, string>} tsupSources package name -> tsup config source
 *   (absent: the package has no tsup config and bundles nothing)
 */
export function computeBundledPublic(pkgs, tsupSources) {
  const byName = new Map()
  for (const pkg of pkgs) if (pkg?.name) byName.set(pkg.name, pkg)
  const isPublic = (n) => byName.has(n) && byName.get(n).private !== true
  const out = new Map()

  for (const root of byName.values()) {
    if (root.private === true) continue
    // Unreadable or missing config: only the explicit fallback bundlers count.
    const parsed = tsupSources.has(root.name) ? parseNoExternal(tsupSources.get(root.name)) : null
    let matchers
    if (parsed?.reliable) matchers = parsed.matchers
    else if (FALLBACK_BUNDLERS.includes(root.name)) matchers = [() => true]
    else continue
    if (!matchers.length) continue

    const installed = new Set(names(root, RUNTIME_FIELDS))
    const found = new Set()
    const seen = new Set()
    const stack = names(root, [...RUNTIME_FIELDS, 'devDependencies'])
    while (stack.length) {
      const n = stack.pop()
      if (seen.has(n) || NON_BUNDLED.has(n) || !byName.has(n)) continue
      seen.add(n)
      if (isPublic(n)) {
        // A public package stays external unless `noExternal` matches it (and
        // the root does not install it): then it is inlined, and so is
        // everything it imports, so the walk goes on through its runtime edges.
        if (n === root.name || installed.has(n) || !matchers.some((m) => m(n))) continue
        found.add(n)
      }
      stack.push(...names(byName.get(n), RUNTIME_FIELDS))
    }
    if (found.size) out.set(root.name, found)
  }
  return out
}

/** `Map<name, 'patch'|'minor'|'major'>`: the highest bump each changeset asks for. */
export function pendingBumps(changesets) {
  const bumps = new Map()
  for (const md of changesets) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
    if (!fm) continue
    for (const line of fm[1].split('\n')) {
      const m = /^\s*["']?([^"':]+)["']?\s*:\s*(major|minor|patch)\s*$/.exec(line)
      if (m && RANK[m[2]] > (RANK[bumps.get(m[1].trim())] ?? 0)) bumps.set(m[1].trim(), m[2])
    }
  }
  return bumps
}

/**
 * The packages to add: `[{ name, bump, because }]` (empty when nothing is
 * missing). Deterministic order, so a second run over the result adds nothing.
 *
 * @param {object} input
 * @param {Array<object>} input.pkgs every workspace package.json
 * @param {Map<string, string>} input.tsupSources package name -> tsup config source
 * @param {string[]} input.changesets markdown of every pending changeset
 */
export function planBundledReleases({ pkgs, tsupSources, changesets }) {
  const bundled = computeBundledPublic(pkgs, tsupSources)
  const version = new Map(pkgs.filter((p) => p?.name && p.private !== true).map((p) => [p.name, p.version]))
  const bumps = pendingBumps(changesets)
  const added = []

  // Never lowers a bump: a bundler with a patch changeset and a major bundled
  // package is added again at minor (changesets keeps the highest).
  const raise = (name, bump, because) => {
    if (RANK[bump] <= (RANK[bumps.get(name)] ?? 0)) return false
    bumps.set(name, bump)
    added.push({ name, bump, because })
    return true
  }

  // One fixpoint for both rules: a baker raised here may itself be bundled.
  for (let changed = true; changed; ) {
    changed = false
    for (const bundler of [...bundled.keys()].sort()) {
      const hits = [...bundled.get(bundler)].filter((n) => bumps.has(n)).sort()
      if (!hits.length) continue
      const bump = hits.some((n) => bumps.get(n) === 'major') ? 'minor' : 'patch'
      if (raise(bundler, bump, `it bundles ${hits.join(', ')}`)) changed = true
    }
    for (const [baker, source] of Object.entries(VERSION_BAKERS)) {
      const level = bumps.get(source)
      if (bumps.has(baker) || !version.has(baker) || !level) continue
      if (breaksCaret(version.get(source), level)) {
        if (raise(baker, 'patch', `it bakes the range of ${source}, which gets a ${level}`)) changed = true
      }
    }
  }
  return added
}

/**
 * True when `^version` does not accept the version after a `level` bump:
 * `^1.2.3` takes minors and patches, `^0.1.3` patches only, `^0.0.3` nothing.
 */
export function breaksCaret(version, level) {
  const [major, minor] = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0)
  if (level === 'major') return true
  if (level === 'minor') return major === 0
  return major === 0 && minor === 0
}

/**
 * The changeset markdown for `added` (from `planBundledReleases`), or null when
 * there is nothing to write. With `existing` (the generated file already on
 * disk) the result keeps its entries and notes (stale ones too: an entry for a
 * package that no longer needs it stays, an accepted extra patch), each package at the highest of
 * the two bumps, so rewriting the file never loses anything.
 */
export function renderChangeset(added, existing = null) {
  if (!added.length) return null
  const bumps = existing ? pendingBumps([existing]) : new Map()
  const notes = existing ? existing.split(/\r?\n/).filter((l) => l.startsWith('- `')) : []
  for (const a of added) {
    if (RANK[a.bump] > (RANK[bumps.get(a.name)] ?? 0)) bumps.set(a.name, a.bump)
    notes.push(`- \`${a.name}\` (${a.bump}): ${a.because}.`)
  }
  const front = [...bumps].map(([name, bump]) => `"${name}": ${bump}`).join('\n')
  return `---\n${front}\n---\n\nRelease the packages that carry another released package.\n\n${notes.join('\n')}\n`
}
