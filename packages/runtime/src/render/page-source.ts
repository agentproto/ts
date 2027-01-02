/**
 * Which page files `page_render` will hand to the browser, and how it names the
 * file it writes.
 *
 * The read root is the CALLING session's working directory (`cwd`), resolved to
 * its real path; an absolute source is accepted only inside it. Above that
 * containment sit the same guards the daemon's file tools apply: the agentproto
 * home's own policy (`refuseSecretRead` — everything that authenticates is
 * closed, the worktrees a session works in stay open), a short list of
 * credential folders outside that home, and the caller's AIP-34 node scope.
 *
 * Two limits are the tool's contract, not bugs: a page may reference an absolute
 * `file:///…` path or a network resource, which the browser then loads with the
 * DAEMON's rights — the daemon cannot filter those subresource loads on Chrome's
 * behalf. The risk is bounded because only a page already sitting in the
 * session's working directory is rendered: a page the agent wrote tells it
 * nothing new, and a page it did not write it can already read with `file_read`.
 */
import { readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { refuseSecretRead } from "../access/protected-files.js"
import { RenderError } from "./errors.js"

/** Source pages larger than this are refused (`render:too_large`). */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024

/** Bytes read to decide whether a file is an HTML page. */
const SNIFF_BYTES = 2048

/** Folders of a home no page is ever read from, whatever root it appears under. */
const DENIED_IN_HOME = [".ssh", ".gnupg", ".aws", ".config", ".codex", ".kube", ".docker"]

/** Keychain folders, refused under any root. */
const DENIED_ABSOLUTE = ["/Library/Keychains"]

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** True when `path` is `dir` or sits below it, ignoring a trailing separator. */
function insideDeniedDir(path: string, dir: string): boolean {
  const trimmed = dir.endsWith(sep) ? dir.slice(0, -1) : dir
  return path === trimmed || path.startsWith(`${trimmed}${sep}`)
}

function deniedDirs(home: string): string[] {
  return [...DENIED_IN_HOME.map(name => join(home, name)), join(home, "Library", "Keychains"), ...DENIED_ABSOLUTE]
}

/**
 * The refusal for a path under a credential folder or a dependency cache, if it
 * is one. Both spellings of the home are judged: a path can reach it through a
 * link (`/var` and `/private/var` are the same folder on macOS).
 */
function denialFor(candidate: string, homes: readonly string[]): string | undefined {
  for (const home of homes) {
    for (const dir of deniedDirs(home)) {
      if (insideDeniedDir(candidate, dir)) return `"${candidate}" is under ${dir}, which page_render never reads`
    }
  }
  const segments = candidate.split(sep)
  for (let i = 0; i + 1 < segments.length; i++) {
    if (segments[i] === "node_modules" && segments[i + 1] === ".cache") {
      return `"${candidate}" is inside node_modules/.cache, which page_render never reads`
    }
  }
  return undefined
}

/**
 * `doctype` or `<html`, past a UTF-8 BOM and leading whitespace, in the first
 * bytes of the file. Anything else — a binary, JSON, a Markdown page — is not a
 * page this tool can render.
 */
export function looksLikeHtml(head: Buffer): boolean {
  let start = 0
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) start = 3
  const text = head.subarray(start, Math.min(head.length, start + SNIFF_BYTES)).toString("latin1")
  const trimmed = text.replace(/^[\s]+/, "")
  return /^<!doctype[\s>]/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)
}

export interface ResolveReadablePathOptions {
  /** As the caller gave it: relative to the session's working directory, or absolute. */
  raw: string
  /** The calling session's working directory. Resolved to its real path first: on
   *  macOS a session's `cwd` can be spelled through a link (`/tmp`, `/var`, a
   *  symlinked checkout), and the file it names is then compared by real path. */
  root: string
  /** AIP-34 node scope of the caller. Absent: nothing is walled. */
  visible?: (abs: string) => boolean
  /** Home whose credential folders are refused. Default the daemon user's. */
  home?: string
  /** Refuse a file above this size. No limit when absent. */
  maxBytes?: number
  /** Require the file to open with a doctype or `<html` (a page, not a resource). */
  requireHtml?: boolean
}

/**
 * The real path of a file the render may read, after every refusal: the page
 * itself, and every file the page loads on its own (an image, a stylesheet, a
 * script, a frame — all of them confined to the same folder). Throws
 * {@link RenderError} with `render:path_outside_workspace` (a path outside the
 * session's working directory), `render:path_denied` (a credential folder, the
 * agentproto home's secrets, or outside the caller's node scope),
 * `render:not_a_file`, `render:too_large` or `render:not_html`.
 */
export async function resolveReadablePath(opts: ResolveReadablePathOptions): Promise<string> {
  const { raw } = opts
  if (raw.length === 0) throw new RenderError("render:not_a_file", "source is empty")
  if (raw.startsWith("file://")) {
    throw new RenderError(
      "render:path_outside_workspace",
      "source: give a path in this session's working directory, or an http(s) URL — not a file:// URL",
    )
  }
  const spelledHome = opts.home ?? homedir()
  const homes = [spelledHome, await realpath(spelledHome).catch(() => spelledHome)]
  let root: string
  try {
    root = await realpath(resolve(opts.root))
  } catch {
    throw new RenderError("render:path_outside_workspace", `this session's working directory (${opts.root}) is gone`)
  }
  const spelledRoot = resolve(opts.root)
  const candidate = isAbsolute(raw) ? normalize(raw) : normalize(join(root, raw))
  // Either spelling of the root accepts the path: an agent that spells its own
  // working directory the way the daemon recorded it must not be refused. The
  // REAL destination is still what the checks below judge.
  if (!isWithin(candidate, root) && !isWithin(candidate, spelledRoot)) {
    throw new RenderError(
      "render:path_outside_workspace",
      `"${raw}" is outside this session's working directory (${root})`,
    )
  }
  const lexicalDenial = denialFor(candidate, homes)
  if (lexicalDenial !== undefined) throw new RenderError("render:path_denied", lexicalDenial)

  let real: string
  try {
    real = await realpath(candidate)
  } catch {
    throw new RenderError("render:not_a_file", `"${raw}" does not exist in this session's working directory`)
  }
  if (!isWithin(real, root)) {
    throw new RenderError(
      "render:path_outside_workspace",
      `"${raw}" leads outside this session's working directory (${real})`,
    )
  }
  const realDenial = denialFor(real, homes)
  if (realDenial !== undefined) throw new RenderError("render:path_denied", realDenial)
  try {
    refuseSecretRead(real)
  } catch (err) {
    throw new RenderError("render:path_denied", err instanceof Error ? err.message : String(err))
  }
  if (opts.visible && !opts.visible(real)) {
    throw new RenderError(
      "render:path_denied",
      `"${raw}" is outside the node scope of this session (AIP-34)`,
    )
  }

  let size: number
  try {
    const info = await stat(real)
    if (!info.isFile()) throw new RenderError("render:not_a_file", `"${raw}" is not a regular file`)
    size = info.size
  } catch (err) {
    if (err instanceof RenderError) throw err
    throw new RenderError("render:not_a_file", `"${raw}" cannot be read`)
  }
  const maxBytes = opts.maxBytes
  if (maxBytes !== undefined && size > maxBytes) {
    throw new RenderError(
      "render:too_large",
      `"${raw}" is ${size} bytes: over ${Math.floor(maxBytes / (1024 * 1024))} MB is refused`,
    )
  }
  if (opts.requireHtml === true) {
    let head: Buffer
    try {
      head = (await readFile(real)).subarray(0, SNIFF_BYTES)
    } catch {
      throw new RenderError("render:not_a_file", `"${raw}" cannot be read`)
    }
    if (!looksLikeHtml(head)) {
      throw new RenderError(
        "render:not_html",
        `"${raw}" does not start with a doctype or <html: only an HTML page can be rendered`,
      )
    }
  }
  return real
}

/** The page to render: a readable file that really is an HTML page, at most {@link MAX_PAGE_BYTES}. */
export function resolvePageFile(opts: ResolveReadablePathOptions): Promise<string> {
  return resolveReadablePath({ ...opts, requireHtml: true, maxBytes: opts.maxBytes ?? MAX_PAGE_BYTES })
}

/** File name characters `out` accepts: no separator, no `..`, no hidden control. */
const OUT_NAME = /^[A-Za-z0-9._-]+$/

/**
 * The destination file name, with the format's extension appended when the name
 * does not already carry it. `out` names a file IN the session's working
 * directory: a path separator, `..`, or any character outside
 * `[A-Za-z0-9._-]` is refused (`render:path_denied`).
 */
export function resolveOutName(raw: string, format: "png" | "pdf"): string {
  const name = raw.trim()
  if (name.length === 0) throw new RenderError("render:path_denied", "out is empty")
  if (!OUT_NAME.test(name) || name === "." || name === "..") {
    throw new RenderError(
      "render:path_denied",
      `out must be a plain file name (letters, digits, dot, dash, underscore), got "${raw}"`,
    )
  }
  const ext = `.${format}`
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`
}
