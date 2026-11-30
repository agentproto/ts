/**
 * Preview attachments: the file names `preview.attachments` lists and the
 * one resolver every renderer uses (the approval page's files routes, a
 * chat adapter's uploads). The preview is written by whoever opened the
 * request, so every name is untrusted: a name is only ever read when it is
 * a plain relative path with no `..` segment AND its real path (symlinks
 * followed) is still inside the real path of the folder. Anything else, a
 * missing file or one over the limit becomes a problem line the renderer
 * prints: nothing is dropped silently.
 *
 * Renderer-specific choices (which of these files an environment can show,
 * and as what) are the adapter's, not this module's.
 */

import { open, readdir, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, sep, win32 } from "node:path"

import { attachmentNameOf } from "./preview.js"

export const MAX_ATTACHMENTS = 10
/** The largest file a preview attachment may be (the historical chat-upload
 * cap; a renderer may enforce a tighter one). */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_NAME_CHARS = 120

export interface AttachmentFile {
  /** The name as the preview gave it. */
  name: string
  /** Real absolute path, already checked to be inside the folder. */
  path: string
  size: number
}

export interface AttachmentProblem {
  name: string
  reason: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`
}

/** A name as a card prints it. */
export function shortName(value: string): string {
  return value.length > MAX_NAME_CHARS ? `${value.slice(0, MAX_NAME_CHARS)}...` : value
}

/**
 * The file names of `preview.attachments`. `claimed` is false when the preview
 * has no list of names there (absent, a list of objects with no name, or a
 * mail preview's `[{ fileName, sizeBytes }]`): the key is then left to the card's
 * ordinary rendering and nothing is sent.
 */
export function readAttachmentNames(preview: unknown): {
  claimed: boolean
  names: string[]
  problems: AttachmentProblem[]
} {
  const all = isRecord(preview) ? preview.attachments : undefined
  // A mail preview's object entries (`{ fileName, sizeBytes }`) are rendered by
  // the card as is: only its string entries are file names.
  const isMail = isRecord(preview) && preview.kind === "mail"
  const raw = isMail && Array.isArray(all) ? all.filter(item => typeof item === "string") : all
  if (!Array.isArray(raw) || !raw.some(item => attachmentNameOf(item) !== undefined)) {
    return { claimed: false, names: [], problems: [] }
  }
  const names: string[] = []
  const problems: AttachmentProblem[] = []
  let extra = 0
  for (const item of raw) {
    const name = attachmentNameOf(item)
    if (name === undefined || name.trim() === "") {
      problems.push({ name: "(entry)", reason: "not a file name" })
    } else if (names.includes(name)) {
      continue
    } else if (names.length >= MAX_ATTACHMENTS) {
      extra++
    } else {
      names.push(name)
    }
  }
  if (extra > 0) {
    problems.push({ name: `${extra} more`, reason: `over the limit of ${MAX_ATTACHMENTS} attachments per card` })
  }
  return { claimed: true, names, problems }
}

/** A plain relative path: not absolute (POSIX or Windows), no `..`, no NUL. */
function isSafeRelative(name: string): boolean {
  if (name.includes("\0") || isAbsolute(name) || win32.isAbsolute(name)) return false
  const segments = name.split(/[\\/]+/)
  return !segments.includes("..") && segments.some(s => s !== "" && s !== ".")
}

export function isInside(realRoot: string, realTarget: string): boolean {
  return realTarget.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)
}

async function realDir(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path)
    return (await stat(real)).isDirectory() ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * The folder an approval's attachments are relative to, inside the data root
 * of the app that opened it: `preview.attachmentsDir` when given, else
 * `preview.dossier`, else the data root itself. A `dossier` that is not a
 * direct child of the data root is looked up one level down (the CRM app keeps
 * `<company>/<role>` under `kits/`), and only when exactly one folder matches.
 * Undefined when nothing matches or the folder would leave the data root.
 */
export async function approvalAttachmentDir(preview: unknown, dataRoot: string): Promise<string | undefined> {
  const root = await realDir(dataRoot)
  if (!root) return undefined
  const p = isRecord(preview) ? preview : {}
  const explicit = typeof p.attachmentsDir === "string" ? p.attachmentsDir : undefined
  const rel = explicit ?? (typeof p.dossier === "string" ? p.dossier : undefined)
  if (rel === undefined) return root
  if (!isSafeRelative(rel)) return undefined

  const direct = await realDir(join(root, rel))
  if (direct) return isInside(root, direct) ? direct : undefined
  if (explicit !== undefined) return undefined

  const matches: string[] = []
  let children: string[]
  try {
    children = await readdir(root)
  } catch {
    return undefined
  }
  for (const child of children) {
    if (child.startsWith(".")) continue
    const candidate = await realDir(join(root, child, rel))
    if (candidate && isInside(root, candidate)) matches.push(candidate)
  }
  return matches.length === 1 ? matches[0] : undefined
}

/** Check every name against `dir`. Each name ends up in exactly one list. */
export async function resolveAttachments(
  names: readonly string[],
  dir: string | undefined,
): Promise<{ files: AttachmentFile[]; problems: AttachmentProblem[] }> {
  const files: AttachmentFile[] = []
  const problems: AttachmentProblem[] = []
  const root = dir === undefined ? undefined : await realDir(dir)
  for (const raw of names) {
    const name = shortName(raw)
    if (!isSafeRelative(raw)) {
      problems.push({ name, reason: "refused, the path leaves the approval folder" })
      continue
    }
    if (!root) {
      problems.push({ name, reason: "no folder is known for this approval" })
      continue
    }
    let real: string
    try {
      real = await realpath(join(root, raw))
    } catch {
      problems.push({ name, reason: "file not found" })
      continue
    }
    if (!isInside(root, real)) {
      problems.push({ name, reason: "refused, the path leaves the approval folder" })
      continue
    }
    const info = await stat(real).catch(() => undefined)
    if (!info || !info.isFile()) {
      problems.push({ name, reason: info ? "not a file" : "file not found" })
      continue
    }
    if (info.size === 0) {
      problems.push({ name, reason: "empty file" })
      continue
    }
    if (info.size > MAX_ATTACHMENT_BYTES) {
      problems.push({
        name,
        reason: `too large (${humanSize(info.size)}, over the ${humanSize(MAX_ATTACHMENT_BYTES)} attachment limit)`,
      })
      continue
    }
    files.push({ name, path: real, size: info.size })
  }
  return { files, problems }
}
