#!/usr/bin/env node
/**
 * check-docs-paths: fail when a markdown file under `docs/` points at a file
 * that does not exist, or when a `docs/design/*.md` page lacks a status line.
 *
 * Checks, over tracked markdown under `docs/`:
 *   1. every relative link `[text](path)` resolves to an existing file or
 *      directory (anchors, queries, absolute URLs and mailto are ignored);
 *   2. every concrete `docs/<path>.<ext>` mention resolves (code fences and
 *      glob or placeholder forms are skipped);
 *   3. every `docs/design/*.md` page carries a `Status` line and a date
 *      (`YYYY-MM-DD`) within its first 20 lines.
 *
 * Usage: node scripts/check-docs-paths.mjs
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** Strip fenced code blocks so example links inside them are not checked. */
export function stripFences(text) {
  return text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
}

/** Relative link targets of a markdown text, anchors/queries removed. */
export function relativeLinks(text) {
  const out = []
  const re = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
  for (const m of stripFences(text).matchAll(re)) {
    const raw = m[1]
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#") || raw.startsWith("/")) continue
    const target = raw.split("#")[0].split("?")[0]
    if (target) out.push(target)
  }
  return out
}

/** Concrete `docs/...ext` path mentions in a text. */
export function docsMentions(text) {
  const out = []
  const re = /(?<![\w./-])docs\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g
  for (const m of text.matchAll(re)) {
    const p = m[0].replace(/[.,;:]+$/, "")
    out.push(p)
  }
  return out
}

/** True when the first lines of a design page hold a status and a date. */
export function hasStatusHeader(text) {
  const head = text.split("\n").slice(0, 20).join("\n")
  return /^[>\s]*\**Status\**:?/im.test(head) && /\b\d{4}-\d{2}-\d{2}\b/.test(head)
}

function tracked() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter(Boolean)
}

function main() {
  const files = tracked()
  const problems = []
  for (const f of files) {
    if (!f.startsWith("docs/") || !f.endsWith(".md")) continue
    let text
    try {
      text = readFileSync(join(ROOT, f), "utf8")
    } catch {
      continue
    }
    for (const t of relativeLinks(text)) {
      if (!existsSync(resolve(ROOT, dirname(f), t))) problems.push(`${f}: broken link ${t}`)
    }
    for (const p of docsMentions(stripFences(text))) {
      if (!existsSync(join(ROOT, p))) problems.push(`${f}: missing path ${p}`)
    }
    if (/^docs\/design\/[^/]+\.md$/.test(f) && !hasStatusHeader(text)) {
      problems.push(`${f}: no "Status:" line with a date (YYYY-MM-DD) in the first 20 lines`)
    }
  }
  if (problems.length) {
    console.error(`check-docs-paths: ${problems.length} problem(s)`)
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
  console.log("check-docs-paths: ok")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
