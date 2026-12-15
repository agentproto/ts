import { existsSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"

/**
 * Walk up from `startDir` looking for an app root — a directory whose own
 * `.agentproto/APP.md` exists — stopping at the filesystem root. Mirrors how
 * `git`/`tsconfig` resolve upward from a file to its owning project: an
 * AIP-53 app's `workflows[].path` (APP.md frontmatter) is an arbitrary
 * relative path under the app dir, so there's no fixed depth to strip off a
 * WORKFLOW.md's own path — the marker file is the only reliable anchor.
 * Returns undefined when no ancestor carries one (a bare WORKFLOW.md with no
 * owning app bundle at all).
 */
export function findAppRootFromFile(startDir: string): string | undefined {
  let dir = startDir
  for (;;) {
    if (existsSync(join(dir, ".agentproto", "APP.md"))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** `path` is strictly below `root`. */
export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}
