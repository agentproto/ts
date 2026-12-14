/**
 * Per-worktree session env file — `<git-dir>/agentproto/session.env`.
 *
 * A worktree's `setup` hooks sometimes decide settings that every later
 * command in that worktree must also use (the motivating case: pnpm's global
 * virtual store, enabled through two env vars the install itself sets). The
 * file is GitHub Actions' `$GITHUB_ENV`, scoped to one worktree: a hook
 * appends `KEY=VALUE` lines (the path arrives in
 * `AGENTPROTO_SESSION_ENV_FILE`, see `ENV_VARS.sessionEnvFile` in `env.ts`),
 * and every LOCAL session the daemon spawns with a cwd inside that worktree
 * gets the parsed vars in its child env.
 *
 * The file lives OUTSIDE the working tree, in the worktree's own git admin
 * dir (`git rev-parse --absolute-git-dir`; for a linked worktree that is
 * `<main>/.git/worktrees/<name>`), so it is never committed, shows up in no
 * `git status`, and dies with `git worktree remove`/`prune` — colocated with
 * the artifact it configures, like `agentproto-worktree.json`.
 *
 * THE FORMAT (also implemented, synchronously, in
 * `packages/runtime/src/git/session-env-file.ts` — the daemon's spawn paths
 * are synchronous and cannot import this package; keep the two in sync):
 *
 *   - one var per line: `KEY=VALUE` or `export KEY=VALUE`;
 *   - blank lines and lines starting with `#` are ignored;
 *   - KEY must match `^[A-Za-z_][A-Za-z0-9_]*$`;
 *   - VALUE is everything after the first `=`; ONE pair of matching
 *     surrounding quotes (`'...'` or `"..."`) is stripped, nothing else is
 *     unescaped;
 *   - later lines win;
 *   - invalid lines are skipped (logged at debug level, never thrown);
 *   - reserved keys are dropped: any `AGENTPROTO_*` (the daemon's identity
 *     vars included — `AGENTPROTO_SESSION_ID`, `AGENTPROTO_WORKSPACE_SLUG`,
 *     named in `packages/runtime/src/session-env.ts`), plus `PATH`, `HOME`
 *     and `NODE_OPTIONS`. A worktree file can never forge a session's
 *     identity or break its runtime.
 */

import { mkdir, open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { execGit } from "./exec.js"

/** The file's path relative to the worktree's git admin dir. */
export const SESSION_ENV_RELATIVE_PATH = "agentproto/session.env"

/** Env-var key pattern a session.env line must carry. */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Keys a session.env entry may never set (dropped by the parser, never an
 *  error): the daemon's own `AGENTPROTO_*` namespace, plus the three vars a
 *  child runtime depends on inheriting verbatim. */
const RESERVED_KEYS = new Set(["PATH", "HOME", "NODE_OPTIONS"])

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
 * invalid line is skipped with a debug-level note. See the module doc for
 * the full format; later lines win.
 */
export function parseSessionEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    // `export KEY=VALUE` (GitHub Actions / shell sourcing compatibility) —
    // exactly one `export` keyword, then whitespace.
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

/**
 * The absolute path of the worktree's session env file, or `undefined` when
 * `worktreePath` is not inside a git worktree (git itself failed) — never a
 * throw: a missing file is "no extra vars", not an error.
 */
export async function sessionEnvFilePath(worktreePath: string): Promise<string | undefined> {
  let gitDir: string
  try {
    const result = await execGit(worktreePath, ["rev-parse", "--absolute-git-dir"])
    gitDir = result.stdout.trim()
  } catch {
    return undefined
  }
  if (!gitDir) return undefined
  return join(gitDir, SESSION_ENV_RELATIVE_PATH)
}

/**
 * Create the worktree's session env file if it does not exist yet — the
 * provisioner runs this right before the setup hooks so a hook can append to
 * it (`open` with flag `"a"` creates without truncating; an existing file,
 * e.g. one a previous provision of the same path wrote, is left intact).
 * Returns the path, or `undefined` when the worktree has no git dir.
 */
export async function ensureSessionEnvFile(worktreePath: string): Promise<string | undefined> {
  const path = await sessionEnvFilePath(worktreePath)
  if (!path) return undefined
  await mkdir(dirname(path), { recursive: true })
  const handle = await open(path, "a")
  await handle.close()
  return path
}
