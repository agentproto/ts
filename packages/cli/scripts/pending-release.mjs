/**
 * The release a build made from this checkout will become: the version in
 * package.json, raised by the changesets that are not released yet. A checkout
 * keeps the last published version until the release, so without this an app
 * that needs the next one could not run on the build that already has what it
 * needs. The release empties `.changeset/`: a published package has none.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const BUMPS = ["patch", "minor", "major"]

/** The bump a changeset's frontmatter declares for `name`, or undefined. */
function bumpFor(source, name) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? ""
  for (const line of block.split(/\r?\n/)) {
    const entry = /^\s*["']?([^"':]+)["']?\s*:\s*["']?(major|minor|patch)["']?\s*$/.exec(line)
    if (entry?.[1] === name) return entry[2]
  }
  return undefined
}

/** `undefined` when no pending changeset names the package, or outside a checkout. */
export function pendingRelease({ dir, name, version }) {
  let files
  try {
    files = readdirSync(dir).filter(f => f.endsWith(".md") && f !== "README.md")
  } catch {
    return undefined
  }
  const highest = Math.max(-1, ...files.map(f => BUMPS.indexOf(bumpFor(readFileSync(join(dir, f), "utf8"), name) ?? "")))
  const numbers = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (highest < 0 || !numbers) return undefined
  const [major, minor, patch] = numbers.slice(1).map(Number)
  if (BUMPS[highest] === "major") return `${major + 1}.0.0`
  return BUMPS[highest] === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}
