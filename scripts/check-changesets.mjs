#!/usr/bin/env node
/**
 * Validate that every changeset names a real workspace package — and, with
 * `--fix`, auto-correct the one failure mode that is deterministic.
 *
 * `changeset version` hard-errors on an unknown package name — and it only runs
 * on main, after the merge. So a changeset naming a package that doesn't exist
 * takes down every release until someone notices.
 *
 * That is not hypothetical: `.changeset/pr-338-review.md` declared
 * "@agentproto/vscode" (the package is `agentproto-vscode`), and every Release
 * run failed from the moment #338 merged. Nothing caught it, because nothing
 * looked. Changesets are usually written by the agentic reviewer, which is
 * guessing the package name from context — exactly the kind of guess that needs
 * a check against the workspace.
 *
 * The guess is almost always a *scoping* near-miss (`@agentproto/vscode` vs
 * `agentproto-vscode`), which resolves to exactly one real package. `--fix`
 * rewrites those in place, so the reviewer's guess self-heals before it lands
 * instead of reding every later PR's changeset check. A name that resolves to
 * zero or more-than-one workspace package is NOT auto-fixed — that needs a human.
 *
 * Cheap, dependency-free, and runs on the PR that introduces the changeset.
 *
 * Usage: node scripts/check-changesets.mjs [--fix]
 * Exit:  0 = all good (or all bad names auto-fixed) · 1 = an unresolvable name
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

import { computeBundleOwners } from './lib/bundle-owners.mjs'

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')

/** Every package name declared in the workspace. */
export function workspacePackages(root = ROOT) {
  return new Set(workspacePackageJsons(root).map((pkg) => pkg.name))
}

/** Every parsed workspace package.json that has a name. */
export function workspacePackageJsons(root = ROOT) {
  const pkgs = []
  const globs = ['packages', 'adapters']
  const walk = (dir, depth = 0) => {
    if (depth > 3 || !existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.name === 'package.json') {
        try {
          const pkg = JSON.parse(readFileSync(full, 'utf8'))
          if (pkg.name) pkgs.push(pkg)
        } catch {
          /* unparseable package.json is not this script's problem */
        }
      }
    }
  }
  for (const g of globs) walk(resolve(root, g))
  return pkgs
}

/** Package names a changeset's frontmatter declares. */
export function declaredPackages(md) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  if (!fm) return []
  const out = []
  for (const line of fm[1].split('\n')) {
    // `"@scope/name": minor` — quoted or bare, any bump type.
    const m = /^\s*["']?([^"':]+)["']?\s*:\s*(major|minor|patch)\s*$/.exec(line)
    if (m) out.push(m[1].trim())
  }
  return out
}

/**
 * The changeset a sandboxed reviewer handed over in a PR comment
 * (`<!-- agentic-changeset:<path> -->` then a fenced md block): its target
 * path and markdown, or null when the body carries no such block.
 */
export function parseAgenticChangesetComment(body) {
  const m = /<!-- agentic-changeset:(\.changeset\/[A-Za-z0-9._-]+\.md) -->[\s\S]*?```md\n([\s\S]*?)```/.exec(body)
  return m ? { path: m[1], md: m[2] } : null
}

/**
 * True when the `existing` changesets (markdown) already declare every
 * package the `proposed` changeset declares, so adding it would only
 * duplicate a release note (agentproto/ts#2448, #2449).
 */
export function changesetCovered(proposed, existing) {
  const have = new Set(existing.flatMap((md) => declaredPackages(md)))
  return declaredPackages(proposed).every((name) => have.has(name))
}

/**
 * The single workspace package a bad name most likely meant — but only when the
 * answer is unambiguous. Normalising away `@`, `/`, `-` collapses the common
 * scope↔dash confusion (`@agentproto/vscode` ≡ `agentproto-vscode`). Returns
 * the match only if EXACTLY ONE workspace package normalises the same way;
 * zero or several → null (don't guess when it isn't obvious).
 */
export function nearestWorkspaceName(name, known) {
  const norm = (s) => s.replace(/[@/-]/g, '')
  const target = norm(name)
  const matches = [...known].filter((k) => norm(k) === target && k !== name)
  return matches.length === 1 ? matches[0] : null
}

/**
 * Rewrite a changeset's frontmatter, replacing each auto-resolvable bad name
 * with its workspace name. Pure — returns the new text plus what changed and
 * what couldn't be resolved. Only the frontmatter block is touched.
 */
export function fixChangeset(md, known) {
  const fm = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(md)
  const fixed = []
  const unresolved = []
  if (!fm) return { text: md, fixed, unresolved }
  const body = fm[2]
    .split('\n')
    .map((line) => {
      const m = /^(\s*["']?)([^"':]+?)(["']?\s*:\s*(?:major|minor|patch)\s*)$/.exec(line)
      if (!m) return line
      const name = m[2].trim()
      if (known.has(name)) return line
      const to = nearestWorkspaceName(name, known)
      if (!to) {
        unresolved.push(name)
        return line
      }
      fixed.push({ from: name, to })
      return `${m[1]}${to}${m[3]}`
    })
    .join('\n')
  const text = md.slice(0, fm.index) + fm[1] + body + fm[3] + md.slice(fm.index + fm[0].length)
  return { text, fixed, unresolved }
}

/**
 * Rewrite a changeset's frontmatter so no line names a PRIVATE package.
 * A private package is never published (`privatePackages.version: false` in
 * .changeset/config.json), so naming it bumps nothing: its change ships only
 * through the public packages that bundle it. Each private line is replaced by
 * its bundle owners at the same bump (a package already declared keeps the
 * higher bump); a private package nothing bundles is dropped. Pure.
 *
 * @param {string} md changeset markdown
 * @param {Map<string, string[]>} owners private name → bundle owners
 * @param {Set<string>} privateNames every private workspace package
 */
export function retargetPrivatePackages(md, owners, privateNames) {
  const fm = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(md)
  const retargeted = []
  if (!fm) return { text: md, retargeted }
  const rank = { patch: 0, minor: 1, major: 2 }
  const bumps = new Map()
  const order = []
  const add = (name, bump) => {
    if (!bumps.has(name)) order.push(name)
    const prev = bumps.get(name)
    if (prev === undefined || rank[bump] > rank[prev]) bumps.set(name, bump)
  }
  const other = []
  for (const line of fm[2].split('\n')) {
    const m = /^\s*["']?([^"':]+?)["']?\s*:\s*(major|minor|patch)\s*$/.exec(line)
    if (!m) {
      other.push(line)
      continue
    }
    const name = m[1].trim()
    if (!privateNames.has(name)) {
      add(name, m[2])
      continue
    }
    const to = owners.get(name) ?? []
    retargeted.push({ from: name, to })
    for (const owner of to) add(owner, m[2])
  }
  if (retargeted.length === 0) return { text: md, retargeted }
  const body = [...order.map((n) => `"${n}": ${bumps.get(n)}`), ...other.filter((l) => l.trim())].join('\n')
  const text = md.slice(0, fm.index) + fm[1] + body + fm[3] + md.slice(fm.index + fm[0].length)
  return { text, retargeted }
}

const BUMP_LINE = /^\s*["']?[^"':]+["']?\s*:\s*(major|minor|patch)\s*$/
const BUMP_RANK = { patch: 0, minor: 1, major: 2 }

/**
 * Collapse a changeset that stacks several frontmatter blocks into ONE.
 *
 * Changesets parses only the first `---` block; any later block is body text.
 * The agentic reviewer wrote `.changeset/pr-1505-agentic.md` as one block per
 * package (runtime, then apps), so `@agentproto/apps` was silently undeclared
 * and the coverage gate went red. A later block counts only when every line in
 * it is a `name: bump` pair, so a markdown `---` rule in the body is left
 * alone. A package declared twice keeps its highest bump. Pure — returns the
 * text unchanged (merged: false) when there is nothing to collapse.
 */
export function mergeFrontmatterBlocks(md) {
  const lines = md.split('\n')
  if ((lines[0] ?? '').trimEnd() !== '---') return { text: md, merged: false }
  const bumps = new Map()
  const addBump = (line) => {
    const m = /^\s*["']?([^"':]+?)["']?\s*:\s*(major|minor|patch)\s*$/.exec(line)
    const name = m[1].trim()
    const prev = bumps.get(name)
    if (prev === undefined || BUMP_RANK[m[2]] > BUMP_RANK[prev]) bumps.set(name, m[2])
  }
  const bodies = []
  let body = []
  let extra = 0
  let i = 1
  // First (real) frontmatter block.
  for (; i < lines.length && lines[i].trimEnd() !== '---'; i++) {
    if (BUMP_LINE.test(lines[i])) addBump(lines[i])
  }
  if (i >= lines.length) return { text: md, merged: false }
  for (i++; i < lines.length; i++) {
    if (lines[i].trimEnd() === '---') {
      let j = i + 1
      while (j < lines.length && BUMP_LINE.test(lines[j])) j++
      if (j > i + 1 && j < lines.length && lines[j].trimEnd() === '---') {
        for (let k = i + 1; k < j; k++) addBump(lines[k])
        bodies.push(body)
        body = []
        extra++
        i = j
        continue
      }
    }
    body.push(lines[i])
  }
  bodies.push(body)
  if (extra === 0) return { text: md, merged: false }
  const header = [...bumps].map(([name, bump]) => `"${name}": ${bump}`)
  const prose = bodies.map((b) => b.join('\n').trim()).filter(Boolean).join('\n\n')
  return { text: `---\n${header.join('\n')}\n---\n\n${prose}\n`, merged: true }
}

function main(argv) {
  const fix = argv.includes('--fix')
  const pkgJsons = workspacePackageJsons()
  const known = new Set(pkgJsons.map((pkg) => pkg.name))
  const privateNames = new Set(pkgJsons.filter((pkg) => pkg.private === true).map((pkg) => pkg.name))
  const owners = computeBundleOwners(pkgJsons)
  if (known.size === 0) {
    console.error('Found no workspace packages — refusing to pass vacuously.')
    return 1
  }

  const dir = resolve(ROOT, '.changeset')
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')
    : []

  let bad = 0
  let healed = 0
  for (const f of files) {
    const path = resolve(dir, f)
    let md = readFileSync(path, 'utf8')

    const merge = mergeFrontmatterBlocks(md)
    if (merge.merged) {
      if (fix) {
        writeFileSync(path, merge.text)
        md = merge.text
        healed++
        console.log(`✎ .changeset/${f}: merged stacked frontmatter blocks into one`)
      } else {
        console.error(
          `✗ .changeset/${f}: several frontmatter blocks — changesets reads only the first, ` +
            `so the packages in the later ones are never bumped. (run with --fix)`,
        )
        bad++
      }
    }

    if (fix) {
      const { text, fixed } = fixChangeset(md, known)
      if (fixed.length) {
        writeFileSync(path, text)
        md = text
        healed += fixed.length
        for (const { from, to } of fixed) console.log(`✎ .changeset/${f}: "${from}" → "${to}"`)
      }
    }

    {
      const { text, retargeted } = retargetPrivatePackages(md, owners, privateNames)
      for (const { from, to } of retargeted) {
        const where = to.length ? `its bundle owner(s) ${to.map((n) => `"${n}"`).join(', ')}` : 'nothing (no public package bundles it)'
        if (fix) {
          console.log(`✎ .changeset/${f}: private "${from}" → ${where}`)
          healed++
        } else {
          console.error(
            `✗ .changeset/${f}: "${from}" is private, so naming it bumps nothing. ` +
              `Name ${where} instead. (run with --fix)`,
          )
          bad++
        }
      }
      if (fix && retargeted.length) {
        writeFileSync(path, text)
        md = text
      }
    }

    // Re-read from `md` (possibly just healed) so only names we CAN'T fix count.
    for (const name of declaredPackages(md)) {
      if (!known.has(name)) {
        const guess = nearestWorkspaceName(name, known)
        console.error(
          `✗ .changeset/${f}: "${name}" is not a workspace package.` +
            (guess ? ` Did you mean "${guess}"? (run with --fix)` : ''),
        )
        bad++
      }
    }
  }

  if (healed > 0) console.log(`✎ auto-corrected ${healed} changeset issue(s).`)
  if (bad > 0) {
    console.error(
      `\n${bad} changeset problem(s). \`changeset version\` would fail on main and ` +
        `take down every release until fixed — which is exactly what pr-338-review did.`,
    )
    return 1
  }
  console.log(`✓ ${files.length} changeset(s), all package names resolve to the workspace.`)
  return 0
}

// Only run when invoked directly — importing for tests pulls the pure exports.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)))
}
