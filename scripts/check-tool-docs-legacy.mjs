#!/usr/bin/env node
// Guard: LEGACY_UNDOCUMENTED_TOOLS may only shrink.
//
// `packages/runtime/src/tool-docs/legacy.ts` lists, one name per line, the
// daemon tools that have no generated skill doc yet. This script compares the
// file in the working tree with its version on the base ref (default
// `origin/main`) and fails when a name is ADDED. There is no numeric ceiling
// to keep up to date, so there is no way around it by raising a number.
//
// An unknown base ref is an error (exit 2), never a silent skip.
// It does nothing when the file is absent on either side: before the file
// exists, and in the PR that creates it, there is nothing to compare.
//
// Usage: node scripts/check-tool-docs-legacy.mjs [--base <ref>] [--file <path>]
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const LEGACY_FILE = "packages/runtime/src/tool-docs/legacy.ts"

/** Entries of the list: one name per line, quotes and trailing commas stripped. */
export function parseNames(text) {
  const names = new Set()
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/,$/, "")
    const m = /^["'`]([A-Za-z0-9_.:-]+)["'`]$/.exec(line)
    if (m) names.add(m[1])
  }
  return names
}

/** Names present in `head` and absent from `base`, sorted. */
export function findAdded(baseText, headText) {
  const base = parseNames(baseText)
  return [...parseNames(headText)].filter((n) => !base.has(n)).sort()
}

export class UnknownRefError extends Error {}

function refExists(ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function readBase(ref, file) {
  if (!refExists(ref)) {
    throw new UnknownRefError(`base ref "${ref}" is unknown or not fetched; cannot compare (fetch it, e.g. fetch-depth: 0)`)
  }
  try {
    return execFileSync("git", ["show", `${ref}:${file}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return null
  }
}

export function check({ base = "origin/main", file = LEGACY_FILE } = {}) {
  if (!existsSync(file)) return { status: "skip", reason: "file absent in the working tree", added: [] }
  const baseText = readBase(base, file)
  if (baseText === null) return { status: "skip", reason: `file absent on ${base}`, added: [] }
  const added = findAdded(baseText, readFileSync(file, "utf8"))
  return { status: added.length > 0 ? "fail" : "ok", added }
}

function main(argv) {
  const opt = (flag) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  let result
  try {
    result = check({ base: opt("--base"), file: opt("--file") })
  } catch (e) {
    if (!(e instanceof UnknownRefError)) throw e
    console.error(`::error::check-tool-docs-legacy: ${e.message}`)
    return 2
  }
  if (result.status === "skip") {
    console.log(`check-tool-docs-legacy: skipped (${result.reason}).`)
    return 0
  }
  if (result.status === "fail") {
    console.error("::error::LEGACY_UNDOCUMENTED_TOOLS may only shrink; this PR adds:")
    for (const n of result.added) console.error(`  + ${n}`)
    console.error("Write the tool's doc instead of listing it as undocumented.")
    return 1
  }
  console.log("check-tool-docs-legacy: ok (no name added).")
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
