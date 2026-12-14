/**
 * Per-worktree session env file, read SYNCHRONOUSLY on the daemon's local
 * spawn paths (`sessions.ts`'s `spawn()`/`spawnPty()` and `session-spawn.ts`'s
 * `localSpawnEnv` — all return a descriptor, not a promise).
 *
 * `<git-dir>/agentproto/session.env` is the worktree-scoped `$GITHUB_ENV`:
 * a `worktree.setup` hook appends `KEY=VALUE` lines to it (its path arrives
 * in `AGENTPROTO_SESSION_ENV_FILE`), and every local session spawned with a
 * cwd inside that worktree gets the parsed vars merged into its child env.
 * The format, reserved keys and the `<git-dir>` location are owned by
 * `@agentproto/worktree`'s `session-env.ts` (which resolves the path with
 * `git rev-parse --absolute-git-dir`) — THIS module mirrors that format
 * synchronously because the spawn paths cannot import that package
 * (see `git/identity.ts`'s doc for the same dependency reasoning): keep the
 * two parsers in sync. A missing file means no extra vars; nothing here
 * throws.
 */

import { readFileSync, statSync, type Stats } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV } from "../sessions/env.js"

/** The file's path relative to the checkout's git dir. Mirrors
 *  `@agentproto/worktree`'s `SESSION_ENV_RELATIVE_PATH`. */
export const SESSION_ENV_RELATIVE_PATH = "agentproto/session.env"

/** Env-var key pattern a session.env line must carry. */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Keys a session.env entry may never set (dropped by the parser, never an
 *  error): the daemon's own `AGENTPROTO_*` namespace (the two identity vars
 *  among them), plus the three vars a child runtime depends on inheriting
 *  verbatim. */
const RESERVED_KEYS = new Set(["PATH", "HOME", "NODE_OPTIONS", SESSION_ID_ENV, WORKSPACE_SLUG_ENV])

function isReservedKey(key: string): boolean {
  return key.startsWith("AGENTPROTO_") || RESERVED_KEYS.has(key)
}

/** Strip ONE pair of matching surrounding quotes, nothing else. */
function stripMatchingQuotes(value: string): string {
  if (value.length < 2) return value
  const first = value[0]
  if ((first === "'" || first === '"') && value[value.length - 1] === first) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * Parse a session.env file's text into its vars. Pure, never throws: an
 * invalid line is skipped with a debug-level note. One var per line
 * (`KEY=VALUE` or `export KEY=VALUE`), blank lines and `#` comments ignored,
 * later lines win — keep in sync with `@agentproto/worktree`'s
 * `parseSessionEnvFile`.
 */
export function parseSessionEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    // `export KEY=VALUE` — exactly one `export` keyword, then whitespace.
    const afterExport = /^export\s+/.exec(line)?.[0]?.length
    const body = afterExport !== undefined ? line.slice(afterExport) : line
    const eq = body.indexOf("=")
    if (eq <= 0) {
      console.debug(`[session-env] skipping invalid line: ${JSON.stringify(rawLine)}`)
      continue
    }
    const key = body.slice(0, eq)
    if (!KEY_PATTERN.test(key)) {
      console.debug(`[session-env] skipping invalid key: ${JSON.stringify(key)}`)
      continue
    }
    if (isReservedKey(key)) {
      console.debug(`[session-env] dropping reserved key: ${key}`)
      continue
    }
    out[key] = stripMatchingQuotes(body.slice(eq + 1))
  }
  return out
}

function statOrUndefined(path: string): Stats | undefined {
  try {
    return statSync(path)
  } catch {
    return undefined
  }
}

/**
 * The git dir of the checkout containing `dir`, resolved straight off git's
 * on-disk layout (same walk as `git/identity.ts`'s `resolveCheckout`, whose
 * doc explains why not to shell out to `git rev-parse` from a synchronous
 * path): the nearest `.git` wins.
 *
 *   - `.git` is a file holding `gitdir: <admin-dir>` whose back-pointer
 *     (`gitdir` file inside the admin dir) validates: a LINKED worktree's
 *     admin dir — where the provisioner writes the session env file.
 *   - `.git` is a file WITHOUT that shape (a submodule, a
 *     `--separate-git-dir` checkout): not a linked worktree — skip.
 *   - `.git` is a directory: a primary checkout's own git dir (git treats
 *     the main checkout as a worktree too; `rev-parse --absolute-git-dir`
 *     answers `<main>/.git` there).
 *   - nothing: outside any repo — `undefined`.
 */
function gitDirOfCheckout(dir: string): string | undefined {
  let cursor = resolve(dir)
  for (;;) {
    const dotGit = statOrUndefined(join(cursor, ".git"))
    if (dotGit) {
      if (!dotGit.isFile()) return join(cursor, ".git")
      let link: string | undefined
      try {
        link = readFileSync(join(cursor, ".git"), "utf8")
      } catch {
        link = undefined
      }
      const target = link === undefined ? undefined : /^gitdir:\s*(.+)$/m.exec(link)?.[1]?.trim()
      if (!target) return undefined
      const gitDir = isAbsolute(target) ? target : resolve(cursor, target)
      // The back-pointer is what makes this a linked worktree's admin dir
      // rather than a submodule's (see `git/identity.ts`'s doc).
      return statOrUndefined(join(gitDir, "gitdir"))?.isFile() === true ? gitDir : undefined
    }
    const parent = dirname(cursor)
    if (parent === cursor) return undefined // filesystem root — no repo above.
    cursor = parent
  }
}

/**
 * The session.env vars of the git worktree containing `cwd`, or `{}` when
 * there is none, the file doesn't exist yet (a hook may not have run), or it
 * is unreadable — never a throw: extra vars are a best-effort overlay on a
 * spawn, never a reason for it to fail.
 */
export function loadWorktreeSessionEnv(cwd: string | undefined): Record<string, string> {
  if (!cwd) return {}
  const gitDir = gitDirOfCheckout(resolve(cwd))
  if (!gitDir) return {}
  let raw: string
  try {
    raw = readFileSync(join(gitDir, SESSION_ENV_RELATIVE_PATH), "utf8")
  } catch {
    return {}
  }
  return parseSessionEnvText(raw)
}
