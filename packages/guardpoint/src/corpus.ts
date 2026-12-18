/**
 * Replay corpus: one case per YAML or JSON file. A case carries a projection,
 * the expected verdict per rule id, where it comes from, and whether a lifted
 * block on it is an intended change. Loading is strict: an unknown key or a
 * bad value is an error.
 */

import { readdir, readFile, realpath } from "node:fs/promises"
import type { Dirent } from "node:fs"
import { extname, relative, resolve, sep } from "node:path"
import { parse } from "yaml"
import type { Projection } from "./signals.js"

export interface CorpusCase {
  id: string
  projection: Projection
  expected: Record<string, "fire" | "pass">
  origin: string
  note?: string
  change?: "intended"
}

export type CorpusLoadResult =
  | { ok: true; cases: CorpusCase[] }
  | { ok: false; errors: string[] }

const CASE_KEYS = new Set(["id", "projection", "expected", "origin", "note", "change"])
const EXPECTED_VALUES = ["fire", "pass"] as const
const CASE_EXTENSIONS = new Set([".yaml", ".yml", ".json"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isCaseFile(name: string): boolean {
  return CASE_EXTENSIONS.has(extname(name).toLowerCase())
}

async function walkFiles(dir: string, errors: string[]): Promise<string[]> {
  const out: string[] = []
  async function walk(current: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (err) {
      errors.push(`cannot read directory "${current}": ${errorMessage(err)}`)
      return
    }
    entries.sort((a, b) => comparePaths(a.name, b.name))
    for (const entry of entries) {
      const path = resolve(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && isCaseFile(entry.name)) out.push(path)
    }
  }
  await walk(dir)
  return out.sort(comparePaths)
}

function validateProjection(value: unknown, path: string, fail: (message: string) => void): Projection | null {
  if (!isPlainObject(value)) {
    fail(`${path}: field "projection" must be an object`)
    return null
  }
  let valid = true
  if (typeof value.text !== "string") {
    fail(`${path}: field "projection.text" must be a string`)
    valid = false
  }
  if (value.sentences !== undefined) {
    if (!Array.isArray(value.sentences) || value.sentences.some(item => typeof item !== "string")) {
      fail(`${path}: field "projection.sentences" must be an array of strings`)
      valid = false
    }
  }
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments) || value.attachments.some(item => !isPlainObject(item))) {
      fail(`${path}: field "projection.attachments" must be an array of objects`)
      valid = false
    }
  }
  if (value.facts !== undefined) {
    if (!isPlainObject(value.facts)) {
      fail(`${path}: field "projection.facts" must be an object`)
      valid = false
    } else {
      for (const [key, fact] of Object.entries(value.facts)) {
        const ok =
          typeof fact === "boolean" ||
          typeof fact === "number" ||
          (Array.isArray(fact) && fact.every(item => typeof item === "string"))
        if (!ok) {
          fail(
            `${path}: field "projection.facts.${key}" must be a boolean, a number or an array of strings`,
          )
          valid = false
        }
      }
    }
  }
  if (value.addressee !== undefined && typeof value.addressee !== "string") {
    fail(`${path}: field "projection.addressee" must be a string`)
    valid = false
  }
  if (value.truncated !== undefined && typeof value.truncated !== "boolean") {
    fail(`${path}: field "projection.truncated" must be a boolean`)
    valid = false
  }
  return valid ? (value as Projection) : null
}

function validateExpected(
  value: unknown,
  path: string,
  fail: (message: string) => void,
): Record<string, "fire" | "pass"> | null {
  if (!isPlainObject(value)) {
    fail(`${path}: field "expected" must be an object mapping rule ids to fire or pass`)
    return null
  }
  const keys = Object.keys(value)
  if (keys.length === 0) {
    fail(`${path}: field "expected" must name at least one rule`)
    return null
  }
  let valid = true
  const expected: Record<string, "fire" | "pass"> = {}
  for (const [ruleId, verdict] of Object.entries(value)) {
    if (ruleId.trim() === "") {
      fail(`${path}: field "expected" contains an empty rule id`)
      valid = false
      continue
    }
    if (typeof verdict !== "string" || !EXPECTED_VALUES.includes(verdict as "fire" | "pass")) {
      fail(`${path}: field "expected.${ruleId}" must be one of ${EXPECTED_VALUES.join(", ")}`)
      valid = false
      continue
    }
    expected[ruleId] = verdict as "fire" | "pass"
  }
  return valid ? expected : null
}

function parseCase(path: string, raw: unknown, errors: string[]): CorpusCase | null {
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected a YAML or JSON mapping`)
    return null
  }

  let valid = true
  const fail = (message: string): void => {
    errors.push(message)
    valid = false
  }

  for (const key of Object.keys(raw)) {
    if (!CASE_KEYS.has(key)) fail(`${path}: unknown field "${key}"`)
  }

  let id: string | undefined
  if (raw.id === undefined) fail(`${path}: missing required field "id"`)
  else if (typeof raw.id !== "string" || raw.id.trim() === "") {
    fail(`${path}: field "id" must be a non-empty string`)
  } else id = raw.id

  const projection =
    raw.projection === undefined
      ? (fail(`${path}: missing required field "projection"`), null)
      : validateProjection(raw.projection, path, fail)

  const expected =
    raw.expected === undefined
      ? (fail(`${path}: missing required field "expected"`), null)
      : validateExpected(raw.expected, path, fail)

  let origin: string | undefined
  if (raw.origin === undefined) fail(`${path}: missing required field "origin"`)
  else if (typeof raw.origin !== "string" || raw.origin.trim() === "") {
    fail(`${path}: field "origin" must be a non-empty string`)
  } else origin = raw.origin

  let note: string | undefined
  if (raw.note !== undefined) {
    if (typeof raw.note !== "string") fail(`${path}: field "note" must be a string`)
    else note = raw.note
  }

  let change: "intended" | undefined
  if (raw.change !== undefined) {
    if (raw.change !== "intended") fail(`${path}: field "change" must be "intended"`)
    else change = "intended"
  }

  if (!valid || id === undefined || projection === null || expected === null || origin === undefined) {
    return null
  }
  const parsed: CorpusCase = { id, projection, expected, origin }
  if (note !== undefined) parsed.note = note
  if (change !== undefined) parsed.change = change
  return parsed
}

export async function loadCorpus(dir: string): Promise<CorpusLoadResult> {
  const errors: string[] = []
  let root: string
  try {
    root = await realpath(resolve(dir))
  } catch (err) {
    return { ok: false, errors: [`cannot read corpus directory "${dir}": ${errorMessage(err)}`] }
  }

  const paths = await walkFiles(root, errors)
  const cases: CorpusCase[] = []
  const seenIds = new Map<string, string>()

  for (const path of paths) {
    const rel = relative(root, path).split(sep).join("/")
    let raw: unknown
    try {
      const text = await readFile(path, "utf8")
      raw = extname(path).toLowerCase() === ".json" ? JSON.parse(text) : parse(text)
    } catch (err) {
      const format = extname(path).toLowerCase() === ".json" ? "JSON" : "YAML"
      errors.push(`${rel}: invalid ${format}: ${errorMessage(err)}`)
      continue
    }
    const parsed = parseCase(rel, raw, errors)
    if (parsed === null) continue
    const previous = seenIds.get(parsed.id)
    if (previous !== undefined) {
      errors.push(`${rel}: duplicate case id "${parsed.id}" (already defined in ${previous})`)
      continue
    }
    seenIds.set(parsed.id, rel)
    cases.push(parsed)
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, cases }
}
