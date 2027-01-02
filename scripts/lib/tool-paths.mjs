/**
 * Which files the dispatcher's tools may touch. A tool's arguments come from a
 * model that reads PR content, so they are checked here and never trusted.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** Installed or built code: a later step or a lazy import would run it. */
const NEVER_WRITTEN = new Set(['node_modules', 'dist'])

const segmentsUnder = (root, abs) => {
  const rel = relative(root, abs)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel.split(sep).filter(Boolean)
}

const hasGit = (segments) => segments.some((s) => s.toLowerCase() === '.git')

const isLink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}

const isIgnored = (root, rel) => {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, stdio: 'pipe' })
    return true
  } catch (e) {
    // 1 = not ignored. Anything else means we cannot tell.
    return e.status !== 1
  }
}

/** `{ abs }` when `path` may be read, `{ refused }` otherwise. */
export function readablePath(root, path) {
  if (typeof path !== 'string') return { refused: '(refused: the path is not a string)' }
  const abs = resolve(root, path)
  const segments = segmentsUnder(root, abs)
  if (!segments || hasGit(segments)) return { refused: `(refused: ${path} is not a file of this repository)` }
  try {
    const real = segmentsUnder(realpathSync(root), realpathSync(abs))
    if (!real || hasGit(real)) return { refused: `(refused: ${path} links outside the repository files)` }
  } catch (e) {
    if (e.code !== 'ENOENT') return { refused: `(refused: ${path} cannot be resolved)` }
  }
  return { abs }
}

/**
 * `{ abs }` when `path` may be written, `{ refused }` otherwise. `pinned` are
 * the repo-relative paths this run does not deliver; a refusal on one of them is
 * appended to `refusedLog` so the workflow can say it on the thread.
 */
export function writablePath(root, path, { pinned = [], refusedLog } = {}) {
  if (typeof path !== 'string') return { refused: '(refused: the path is not a string)' }
  const abs = resolve(root, path)
  const segments = segmentsUnder(root, abs)
  const no = (why) => ({ refused: `(refused: ${path} ${why})` })
  if (!segments?.length) return no('is outside the repository')
  if (hasGit(segments)) return no('is git metadata')
  try {
    if (segments.some((_, i) => isLink(resolve(root, ...segments.slice(0, i + 1))))) return no('goes through a symbolic link')
  } catch {
    // Not a directory, a link loop, a NUL byte, a name too long…
    return no('cannot be resolved')
  }
  const rel = segments.join('/')
  const lower = rel.toLowerCase()
  if (pinned.some((p) => lower === p.toLowerCase() || lower.startsWith(`${p.toLowerCase()}/`))) {
    try {
      if (refusedLog) appendFileSync(refusedLog, `${rel.replace(/\s+/g, ' ')}\n`)
    } catch (e) {
      // The refusal stands either way; only its mention on the thread is lost.
      console.warn(`[tool-paths] refusal not logged: ${e.message}`)
    }
    return no('cannot be changed by this command. Do not retry: say in your answer that this change has to be made by hand')
  }
  if (segments.some((s) => NEVER_WRITTEN.has(s.toLowerCase())) || isIgnored(root, rel)) {
    return no('is installed, built or ignored content')
  }
  return { abs }
}
