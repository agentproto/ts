/**
 * What the daemon's hand-editable JSON stores share so nothing in them is lost:
 * a file that cannot be read is never rewritten, and writes replace it by
 * rename. Each store keeps its own rule for an entry it cannot read.
 *
 * Messages name files, entries and fields, never their content.
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { z } from "zod"
import { writeFileAtomic } from "../automation/atomic-write.js"

export type KeptJson<T> = { ok: true; value: T } | { ok: false; reason: string; body?: string }

const warned = new Set<string>()

export function warnOnce(message: string): void {
  if (warned.has(message)) return
  warned.add(message)
  console.warn(message)
}

/** The file's envelope, or why it cannot be read. A missing file is `empty`. */
export async function readKeptJson<T>(
  path: string,
  envelope: z.ZodType<T>,
  empty: T,
): Promise<KeptJson<T>> {
  let body: string
  try {
    body = await readFile(path, "utf8")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { ok: true, value: empty }
    return { ok: false, reason: `it cannot be opened (${code})` }
  }
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    // The parser's message quotes the file: keep it out.
    return { ok: false, reason: "it is not valid JSON", body }
  }
  const parsed = envelope.safeParse(json)
  if (!parsed.success) return { ok: false, reason: "its version or layout is not one this daemon reads", body }
  return { ok: true, value: parsed.data }
}

/** For a change: the envelope, or a refusal after copying the file aside. */
export async function openKeptJsonForWrite<T>(
  path: string,
  stored: KeptJson<T>,
  refuse: (message: string) => Error,
): Promise<T> {
  if (stored.ok) return stored.value
  let copied = ""
  if (stored.body !== undefined) {
    const copy = `${path}.unreadable-${createHash("sha256").update(stored.body).digest("hex").slice(0, 12)}`
    await writeFile(copy, stored.body, { flag: "wx", mode: 0o600 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err
    })
    copied = ` A copy is at ${copy}.`
  }
  throw refuse(`${path} was left untouched: ${stored.reason}.${copied} Fix or move the file, then retry.`)
}

export async function writeKeptJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  // A linked file stays a link: replace what it points at.
  const target = await realpath(path).catch(() => path)
  await writeFileAtomic(target, JSON.stringify(value, null, 2) + "\n")
}
