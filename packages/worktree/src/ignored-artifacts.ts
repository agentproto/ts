/**
 * Gitignored files the worktree gc treats as reconstructible build artifacts —
 * and the ones it must not. `git status` (and therefore `computeTreeState`,
 * status.ts) never shows ignored files, and a plain `git worktree remove`
 * tolerates them: a worktree whose only content beyond git's knowledge is an
 * ignored directory reads "clean" all the way down to the removal, and the
 * directory dies with the worktree. That is only safe when every ignored byte
 * is regenerable — `node_modules`, `dist`, a build cache. An ignored `data/`
 * directory is not, so gc must see ignored files before it judges a tree.
 *
 * This module owns the vocabulary:
 *   - {@link DEFAULT_GC_IGNORED_ARTIFACTS} — the baseline list of
 *     reconstructible names (basenames and `*.ext` globs). Deliberately
 *     short: a name NOT on the list is preserved, so "in doubt, keep" is the
 *     default posture, and an operator widens it per call
 *     (`--ignored-artifacts`, `worktree_gc`'s `ignoredArtifacts`) rather than
 *     the baseline silently guessing.
 *   - {@link listIgnoredEntries} — the ignored paths of a worktree, from
 *     `git ls-files --others --ignored --exclude-standard --directory`
 *     (collapsed at the outermost ignored directory) filtered by
 *     `git check-ignore --stdin` so traversal-only parents
 *     (`packages/` above an ignored `packages/foo/node_modules/`) never
 *     masquerade as ignored units.
 *   - {@link preciousIgnoredEntries} — the subset a removal must not lose:
 *     every ignored entry whose basename matches no artifact pattern. A
 *     directory entry whose listed descendants are ALL artifacts is itself an
 *     artifact (a `*.log`-only `logs/` needs no keep), everything else keeps.
 *
 * Matching is by BASENAME of the ignored entry (the collapsed unit git
 * reported), never by path prefix: `build/data/` ignored because `data/` is
 * ignored keeps its data even though `build` is an artifact name, while
 * `packages/foo/node_modules/` matches `node_modules` wherever it sits.
 */

import { execArgv } from "./exec.js"

/**
 * Basenames (and `*.ext` globs) of gitignored entries a gc removal may
 * destroy: install trees, build outputs, tool caches — everything a fresh
 * `install`/`build` regenerates. Overridable per call via
 * `ignoredArtifacts`; `[]` disables the allowlist entirely (every ignored
 * file counts as dirt).
 */
export const DEFAULT_GC_IGNORED_ARTIFACTS: readonly string[] = [
  "node_modules",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".pnpm-store",
  ".eslintcache",
  ".DS_Store",
  "coverage",
  ".nyc_output",
  ".next",
  ".nuxt",
  ".output",
  ".vite",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "*.log",
  "*.tsbuildinfo",
]

/**
 * Resolve a caller's artifact list: `undefined` → the default baseline,
 * an explicit list (`[]` included) is taken literally — the caller named the
 * safe-to-lose set, so nothing unnamed is inferred.
 */
export function resolveGcIgnoredArtifacts(patterns: readonly string[] | undefined): readonly string[] {
  return patterns ?? DEFAULT_GC_IGNORED_ARTIFACTS
}

/** `true` iff `basename` is one of the reconstructible patterns (literal or `*` glob, whole-name match). */
export function isArtifactBasename(basename: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*")) return pattern === basename
    const re = new RegExp(`^${pattern.split("*").map(escapeRegExp).join("[^/]*")}$`)
    return re.test(basename)
  })
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Entries per `git check-ignore` batch — keeps the argv comfortably bounded. */
const CHECK_IGNORE_CHUNK = 200

/** Final path segment of a collapsed ls-files entry (`a/b/node_modules/` → `node_modules`). */
function entryBasename(entry: string): string {
  const trimmed = entry.replace(/\/+$/, "")
  const last = trimmed.split("/").pop() ?? trimmed
  return last
}

/**
 * Every ignored entry of `worktreePath` — untracked files matched by the
 * standard ignore sources (`.gitignore`s, `.git/info/exclude`,
 * `core.excludesFile`), collapsed at the outermost ignored directory
 * (`node_modules/`, `data/`). `git ls-files --others --ignored ... --directory`
 * also emits traversal parents of ignored entries (`packages/` above
 * `packages/foo/node_modules/`) — those are NOT ignored units, so a batched
 * `git check-ignore --stdin` filters them out before this returns. Spawn
 * `cwd` is `repoRoot`, the stable anchor, with `-C worktreePath` for the read
 * itself (same convention as `computeTreeState`, status.ts).
 */
export async function listIgnoredEntries(repoRoot: string, worktreePath: string): Promise<string[]> {
  const listArgs = ["--no-optional-locks", "-C", worktreePath, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]
  const list = await execArgv("git", listArgs, repoRoot)
  if (list.exitCode !== 0) {
    throw new Error(
      `git ls-files --others --ignored failed in ${worktreePath} (exit ${list.exitCode}): ${list.stderr.trim() || list.stdout.trim()}`,
    )
  }
  const entries = list.stdout.split("\0").filter(Boolean)
  if (entries.length === 0) return []
  // `git ls-files --others --ignored ... --directory` also emits traversal
  // parents of ignored entries (`packages/` above
  // `packages/foo/node_modules/`) — those are NOT ignored units. A batched
  // `git check-ignore` filters them out: git answers with exactly the
  // subset that IS ignored (exit 1, not an error, when none is). Chunks keep
  // the argv bounded; `core.quotePath=false` keeps the answer raw like the
  // `-z` listing it is matched against.
  const ignored = new Set<string>()
  for (let i = 0; i < entries.length; i += CHECK_IGNORE_CHUNK) {
    const chunk = entries.slice(i, i + CHECK_IGNORE_CHUNK)
    const check = await execArgv(
      "git",
      ["-c", "core.quotePath=false", "-C", worktreePath, "check-ignore", "--", ...chunk],
      repoRoot,
    )
    if (check.exitCode !== 0 && check.exitCode !== 1) {
      throw new Error(
        `git check-ignore failed in ${worktreePath} (exit ${check.exitCode}): ${check.stderr.trim() || check.stdout.trim()}`,
      )
    }
    for (const line of check.stdout.split("\n")) if (line) ignored.add(line)
  }
  return entries.filter((entry) => ignored.has(entry))
}

/**
 * The ignored entries a removal must not lose: every entry whose basename
 * matches no artifact pattern, with one refinement for collapsed directories
 * git expanded — a directory whose listed descendants are all artifacts is
 * itself reconstructible (`logs/` holding only `*.log` files), while a
 * directory with no listed descendants (`data/`, collapsed whole) keeps
 * unless its own name is an artifact. `[]` from `patterns` keeps everything.
 */
export function preciousIgnoredEntries(entries: readonly string[], patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [...entries]
  const precious = new Set<string>()
  // Deepest first, so a directory is resolved after its descendants.
  const sorted = [...entries].sort((a, b) => b.length - a.length)
  for (const entry of sorted) {
    if (isArtifactBasename(entryBasename(entry), patterns)) continue
    const prefix = entry.endsWith("/") ? entry : `${entry}/`
    const descendants = sorted.filter((other) => other !== entry && other.startsWith(prefix))
    if (descendants.length === 0 || descendants.some((d) => precious.has(d))) precious.add(entry)
  }
  return sorted.filter((entry) => precious.has(entry))
}

/**
 * The ignored entries of `worktreePath` that are NOT reconstructible
 * artifacts — the paths a gc must treat as dirt (and a salvage must archive)
 * before anything is removed. Two spawns: the ignored listing, then the
 * batched `check-ignore` filter (see {@link listIgnoredEntries}).
 */
export async function listPreciousIgnoredEntries(
  repoRoot: string,
  worktreePath: string,
  patterns: readonly string[],
): Promise<string[]> {
  return preciousIgnoredEntries(await listIgnoredEntries(repoRoot, worktreePath), patterns)
}
