/** Writing, removing and sweeping the session token files (see `shape.ts`). */

import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join, relative, resolve, isAbsolute } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"
import { onSessionTokensRevoked, verifySessionToken } from "../credentials.js"
import { parseSessionTokenFile, serializeSessionTokenFile, SESSION_TOKEN_FILE_PREFIX, sessionTokenFileName, type SessionTokenFileContent } from "./shape.js"

/** Where each session's file was written, so a revocation can remove it. */
const written = new Map<string, string>()

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function readContent(path: string): SessionTokenFileContent | undefined {
  try {
    return parseSessionTokenFile(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

/**
 * Write the file for a session, owner-only (0600 in a 0700 directory). The
 * content goes to a new temp file (`wx`: never follows a link, never reuses
 * a file) that then replaces the target by rename, so a link planted at the
 * target is replaced rather than followed. A target owned by another user is
 * left alone. Returns the path, or undefined when nothing was written (also
 * when the directory sits under the session's working directory, where the
 * agent's own tools and its commits could reach it).
 */
export function writeSessionTokenFile(opts: {
  configDir: string
  cwd?: string
  content: SessionTokenFileContent
}): string | undefined {
  const dir = resolve(opts.configDir)
  if (opts.cwd !== undefined && inside(opts.cwd, dir)) return undefined
  const target = join(dir, sessionTokenFileName(opts.content.sessionId))
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    try {
      const st = lstatSync(target)
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) return undefined
    } catch {
      /* no file yet */
    }
    const fd = openSync(tmp, "wx", 0o600)
    try {
      writeFileSync(fd, serializeSessionTokenFile(opts.content))
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, target)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      /* never created */
    }
    return undefined
  }
  // A start of the same id in another dir (a resume that fell back to a fresh dir) leaves no older file behind.
  const previous = written.get(opts.content.sessionId)
  if (previous !== undefined && previous !== target) {
    try {
      unlinkSync(previous)
    } catch {
      /* already gone */
    }
  }
  written.set(opts.content.sessionId, target)
  return target
}

/** Remove the file written for `sessionId`. */
export function removeSessionTokenFile(sessionId: string): void {
  const path = written.get(sessionId)
  if (path === undefined) return
  written.delete(sessionId)
  try {
    unlinkSync(path)
  } catch {
    /* already gone */
  }
}

// Revoking a session's tokens takes its file with it, on every path that revokes.
onSessionTokensRevoked(removeSessionTokenFile)

/** Boot sweep: remove a token file whose token no longer verifies as its session
 *  (retired or pruned while the daemon was down). Returns how many were removed. */
export function sweepStaleSessionTokenFiles(root: string = join(agentprotoHome(), "adapter-config")): number {
  let removed = 0
  let dirs: string[]
  try {
    dirs = readdirSync(root)
  } catch {
    return 0
  }
  for (const d of dirs) {
    let names: string[]
    try {
      names = readdirSync(join(root, d))
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.startsWith(SESSION_TOKEN_FILE_PREFIX)) continue
      const path = join(root, d, name)
      const content = readContent(path)
      if (content === undefined || verifySessionToken(content.token) === content.sessionId) continue
      try {
        unlinkSync(path)
        removed++
      } catch {
        /* raced with a removal */
      }
    }
  }
  return removed
}
