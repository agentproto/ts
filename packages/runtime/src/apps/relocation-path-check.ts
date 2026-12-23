/**
 * Read-only path check run by `app_data_relocate` after the copy is verified
 * and before the record switches (AIP-53 Relocation).
 *
 * The runtime does not know what the fields of an app's files mean, so it
 * never rewrites anything. It only looks, in the JSON / JSONL files of the
 * copy, for string values that were paths and may have stopped working:
 *
 *   - `relative-no-longer-resolves`: a relative value with a `..` segment that
 *     opened something from the file's old place and opens nothing from its
 *     new place (the `..` used to leave the data dir, or reach a sibling that
 *     did not travel);
 *   - `absolute-old-location`: an absolute value that points into the old
 *     data dir, which the relocation retires.
 *
 * The check is bounded (files, bytes per file, time, warnings) and never
 * throws: a cut or an internal error is reported in `cut`, never silent, and
 * never fails the relocation. Unreadable files and invalid JSON are skipped.
 */

import { existsSync } from "node:fs"
import { readFile, readdir, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export type RelocationPathWarningKind = "relative-no-longer-resolves" | "absolute-old-location"

export interface RelocationPathWarning {
  /** File path relative to the data dir (POSIX separators). */
  file: string
  /** Field inside the file, e.g. `refs[0].path`; `line 3: path` for JSONL. */
  field: string
  /** The value as stored. */
  value: string
  kind: RelocationPathWarningKind
}

export interface RelocationPathCheck {
  scannedFiles: number
  /** Entries not read: over the size cap, unreadable, not valid JSON, or a symbolic link. */
  skippedFiles: number
  /** Total warnings found; `warnings` holds at most `maxWarnings` of them. */
  warningCount: number
  warnings: RelocationPathWarning[]
  /** Set when the check stopped before looking at everything, and why. */
  cut?: string
  /** One sentence for the operator, present when there is something to say. */
  message?: string
}

export interface RelocationPathCheckOptions {
  maxFiles?: number
  maxFileBytes?: number
  maxMs?: number
  maxWarnings?: number
  maxLinesPerFile?: number
  /** Clock, for tests. */
  now?: () => number
}

const DEFAULTS = {
  maxFiles: 2000,
  maxFileBytes: 4 * 1024 * 1024,
  maxMs: 5000,
  maxWarnings: 50,
  maxLinesPerFile: 5000,
}
const MAX_VALUE_LENGTH = 1024
const MAX_DEPTH = 64

class Cut extends Error {}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/")
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]/).includes("..")
}

function pathPart(value: string): string {
  const i = value.search(/[#?]/)
  return i === -1 ? value : value.slice(0, i)
}

function isRelativeCandidate(value: string): boolean {
  if (value.length === 0 || value.length > MAX_VALUE_LENGTH) return false
  if (/[\n\r\0]/.test(value) || value.includes("://")) return false
  if (isAbsolute(value) || value.startsWith("~")) return false
  return hasParentSegment(pathPart(value))
}

function pointsIntoOld(value: string, fromDir: string): boolean {
  if (value.length > MAX_VALUE_LENGTH || /[\n\r\0]/.test(value)) return false
  if (!isAbsolute(value)) return false
  // Normalized first: `..` segments may leave the old dir, or come back to it.
  const target = resolve(value)
  return target === fromDir || target.startsWith(fromDir.endsWith(sep) ? fromDir : fromDir + sep)
}

/**
 * Check the copy at `toDir` against the original at `fromDir`. Both must hold
 * the same tree (the relocation verified that just before). Never throws.
 */
export async function checkRelocationPaths(
  fromDir: string,
  toDir: string,
  options: RelocationPathCheckOptions = {},
): Promise<RelocationPathCheck> {
  const o = {
    maxFiles: options.maxFiles ?? DEFAULTS.maxFiles,
    maxFileBytes: options.maxFileBytes ?? DEFAULTS.maxFileBytes,
    maxMs: options.maxMs ?? DEFAULTS.maxMs,
    maxWarnings: options.maxWarnings ?? DEFAULTS.maxWarnings,
    maxLinesPerFile: options.maxLinesPerFile ?? DEFAULTS.maxLinesPerFile,
  }
  const now = options.now ?? Date.now
  const deadline = now() + o.maxMs
  const from = resolve(fromDir)
  const to = resolve(toDir)
  const result: RelocationPathCheck = { scannedFiles: 0, skippedFiles: 0, warningCount: 0, warnings: [] }
  let cut: string | undefined

  const tick = () => {
    if (now() > deadline) throw new Cut(`time limit of ${o.maxMs} ms reached`)
  }
  const add = (w: RelocationPathWarning) => {
    result.warningCount++
    if (result.warnings.length < o.maxWarnings) result.warnings.push(w)
  }

  const visitString = (rel: string, field: string, value: string) => {
    if (pointsIntoOld(value, from)) {
      add({ file: rel, field, value, kind: "absolute-old-location" })
      return
    }
    if (!isRelativeCandidate(value)) return
    const p = pathPart(value)
    const fromHere = resolve(dirname(join(from, rel)), p)
    if (!existsSync(fromHere)) return
    if (!existsSync(resolve(dirname(join(to, rel)), p))) {
      add({ file: rel, field, value, kind: "relative-no-longer-resolves" })
    }
  }

  const walkValue = (rel: string, prefix: string, v: unknown, depth: number, budget: { n: number }, lead = "") => {
    if (depth > MAX_DEPTH) {
      cut ??= `${rel}: values nested deeper than ${MAX_DEPTH} levels were not checked`
      return
    }
    if (++budget.n % 256 === 0) tick()
    if (typeof v === "string") {
      visitString(rel, lead + (prefix === "" ? "(root)" : prefix), v)
    } else if (Array.isArray(v)) {
      v.forEach((item, i) => walkValue(rel, `${prefix}[${i}]`, item, depth + 1, budget, lead))
    } else if (v !== null && typeof v === "object") {
      for (const [k, item] of Object.entries(v)) {
        walkValue(rel, prefix === "" ? k : `${prefix}.${k}`, item, depth + 1, budget, lead)
      }
    }
  }

  const checkFile = async (abs: string, rel: string) => {
    let text: string
    try {
      const st = await stat(abs)
      if (st.size > o.maxFileBytes) {
        result.skippedFiles++
        return
      }
      text = await readFile(abs, "utf8")
    } catch {
      result.skippedFiles++
      return
    }
    const budget = { n: 0 }
    if (rel.endsWith(".jsonl")) {
      const lines = text.split("\n")
      // A final newline ends the last line, it does not start another one.
      if (lines[lines.length - 1] === "") lines.pop()
      let parsed = 0
      let invalid = 0
      for (let i = 0; i < lines.length && i < o.maxLinesPerFile; i++) {
        const line = lines[i]!.trim()
        if (line === "") continue
        let v: unknown
        try {
          v = JSON.parse(line)
        } catch {
          invalid++
          continue
        }
        parsed++
        walkValue(rel, "", v, 0, budget, `line ${i + 1}: `)
      }
      // A blank file is a valid JSONL file with no record: read, not skipped.
      if (parsed === 0 && invalid > 0) result.skippedFiles++
      else result.scannedFiles++
      if (lines.length > o.maxLinesPerFile) {
        cut ??= `${rel}: only the first ${o.maxLinesPerFile} lines were checked`
      }
      return
    }
    let v: unknown
    try {
      v = JSON.parse(text)
    } catch {
      result.skippedFiles++
      return
    }
    result.scannedFiles++
    walkValue(rel, "", v, 0, budget)
  }

  const walkDir = async (dir: string): Promise<void> => {
    tick()
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      cut ??= `${toPosix(relative(to, dir)) || "the data dir"}: the folder could not be read`
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const abs = join(dir, e.name)
      if (e.isDirectory()) {
        await walkDir(abs)
      } else if (e.isFile() && (e.name.endsWith(".json") || e.name.endsWith(".jsonl"))) {
        if (result.scannedFiles + result.skippedFiles >= o.maxFiles) {
          throw new Cut(`file limit of ${o.maxFiles} reached`)
        }
        tick()
        await checkFile(abs, toPosix(relative(to, abs)))
      } else if (e.isSymbolicLink()) {
        // Not followed: its target is checked at its own place in the tree.
        result.skippedFiles++
      }
    }
  }

  try {
    await walkDir(to)
  } catch (err) {
    const stop = err instanceof Cut ? err.message : `the check stopped on an internal error: ${err instanceof Error ? err.message : String(err)}`
    // Keep an earlier, partial cut next to the reason that stopped the check.
    cut = cut === undefined ? stop : `${cut}; ${stop}`
  }

  if (cut !== undefined) result.cut = cut
  const parts: string[] = []
  if (result.warningCount > 0) {
    parts.push(
      `${result.warningCount} path value(s) in the copied data may no longer resolve after the move` +
        (result.warningCount > result.warnings.length ? ` (first ${result.warnings.length} listed)` : "") +
        ". Nothing was rewritten: the runtime does not know what these fields mean; fix them in the app or its data.",
    )
  }
  if (cut !== undefined) parts.push(`The path check was cut short: ${cut}. Files not checked may hold paths that no longer resolve.`)
  if (parts.length > 0) result.message = parts.join(" ")
  return result
}
