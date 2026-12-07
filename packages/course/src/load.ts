import { lstatSync, readdirSync, readFileSync, realpathSync, existsSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { parse as parseYaml } from "yaml"
import type { ZodError } from "zod"
import { CourseError } from "./errors.js"
import { getPointer } from "./json.js"
import { compileMdx, type SafeNode } from "./mdx.js"
import { CoursePath, CourseHeader, ExampleFile, StepHeader, type Ref } from "./schema.js"

export const MAX_STEP_BYTES = 64 * 1024
export const MAX_BLOCK_BYTES = 512 * 1024
export const MAX_COURSE_BYTES = 20 * 1024 * 1024

export interface Issue {
  severity: "error" | "warning"
  /** Short stable key, e.g. `schema`, `mdx`, `missing_file`. */
  code: string
  /** Course-relative file or step id the issue is about. */
  where: string
  message: string
}

export interface LoadedStep {
  /** Position in the course, from the `NN-` prefix order. */
  index: number
  order: string
  /** Course-relative path of the step file. */
  file: string
  header: StepHeader
  /** MDX body, kept raw. */
  body: string
  /** The safe tree compiled from the body; nothing in it executes. */
  tree: SafeNode[]
}

export interface LoadedCourse {
  dir: string
  header: CourseHeader
  /** Body of COURSE.md: the agent's standing instructions. */
  rules: string
  steps: LoadedStep[]
  hasChecksDir: boolean
  /** Reads a text file of the course (path checked, size limited). */
  readText(path: string): string
  exists(path: string): boolean
  /** Reads a value from a reference file (JSON or YAML), server side only. */
  resolveRef(ref: Ref): unknown
}

export class CourseLoadError extends Error {
  readonly issues: Issue[]
  constructor(issues: Issue[]) {
    super(`course cannot be loaded:\n${issues.filter((i) => i.severity === "error").map((i) => `  ${i.where}: ${i.message}`).join("\n")}`)
    this.name = "CourseLoadError"
    this.issues = issues
  }
}

const zodMessage = (e: ZodError) => e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")

/** Splits `---\n<yaml>\n---\n<body>`; null when there is no front matter. */
export function splitFrontMatter(source: string): { yaml: string; body: string } | null {
  const text = source.replace(/^﻿/, "")
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text)
  return m ? { yaml: m[1] ?? "", body: m[2] ?? "" } : null
}

function safePath(root: string, rel: string): string {
  if (!CoursePath.safeParse(rel).success) throw new CourseError("invalid_course", `unsafe path "${rel}"`)
  const full = resolve(root, rel)
  if (full !== root && !full.startsWith(root + sep)) throw new CourseError("invalid_course", `path "${rel}" leaves the course`)
  if (existsSync(full)) {
    const real = realpathSync(full)
    if (real !== root && !real.startsWith(root + sep)) throw new CourseError("invalid_course", `path "${rel}" leaves the course through a link`)
  }
  return full
}

function dirSize(root: string, issues: Issue[]): number {
  let total = 0
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) {
        let real: string | undefined
        try {
          real = realpathSync(p)
        } catch {
          issues.push({ severity: "error", code: "link", where: p.slice(root.length + 1), message: "broken link" })
          continue
        }
        if (real !== root && !real.startsWith(root + sep)) issues.push({ severity: "error", code: "link", where: p.slice(root.length + 1), message: "link leaves the course folder" })
      } else if (st.isDirectory()) walk(p)
      else total += st.size
    }
  }
  walk(root)
  return total
}

/** Reads a course folder, collecting every problem instead of stopping at the first. `course` is absent when COURSE.md is unusable. */
export function readCourse(dirInput: string): { course?: LoadedCourse; issues: Issue[] } {
  const issues: Issue[] = []
  const err = (code: string, where: string, message: string) => issues.push({ severity: "error", code, where, message })
  let dir: string
  try {
    dir = realpathSync(resolve(dirInput))
  } catch {
    err("missing_file", dirInput, "course folder not found")
    return { issues }
  }
  if (dirSize(dir, issues) > MAX_COURSE_BYTES) err("limit", ".", `course folder is larger than ${MAX_COURSE_BYTES} bytes`)

  const readText = (path: string): string => {
    const full = safePath(dir, path)
    const limit = path.startsWith("etapes/") ? MAX_STEP_BYTES : MAX_BLOCK_BYTES
    if (lstatSync(full).size > limit) throw new CourseError("invalid_course", `"${path}" is larger than ${limit} bytes`)
    return readFileSync(full, "utf8")
  }
  const exists = (path: string): boolean => {
    try {
      return existsSync(safePath(dir, path))
    } catch {
      return false
    }
  }
  const refCache = new Map<string, unknown>()
  const resolveRef = (ref: Ref): unknown => {
    if (!ref.file.startsWith("exemple/")) throw new CourseError("invalid_course", `reference file "${ref.file}" must be under exemple/`)
    let doc = refCache.get(ref.file)
    if (doc === undefined) {
      const text = readText(ref.file)
      doc = /\.ya?ml$/.test(ref.file) ? parseYaml(text) : JSON.parse(text)
      refCache.set(ref.file, doc)
    }
    const got = getPointer(doc, ref.pointer)
    if (!got.found) throw new CourseError("invalid_course", `"${ref.pointer}" not found in ${ref.file}`)
    return got.value
  }

  // COURSE.md
  let header: CourseHeader | undefined
  let rules = ""
  if (!exists("COURSE.md")) err("missing_file", "COURSE.md", "COURSE.md is missing")
  else {
    const fm = splitFrontMatter(readText("COURSE.md"))
    if (!fm) err("schema", "COURSE.md", "front matter (--- block) is missing")
    else {
      rules = fm.body
      try {
        const parsed = CourseHeader.safeParse(parseYaml(fm.yaml))
        if (parsed.success) header = parsed.data
        else err("schema", "COURSE.md", zodMessage(parsed.error))
      } catch (e) {
        err("schema", "COURSE.md", `invalid YAML: ${(e as Error).message}`)
      }
    }
  }
  if (!header) return { issues }

  // Steps
  const steps: LoadedStep[] = []
  const orders = new Map<string, string>()
  const ids = new Map<string, string>()
  const stepFiles = exists("etapes") ? readdirSync(join(dir, "etapes")).sort() : []
  if (stepFiles.length === 0) err("schema", "etapes", "the course has no step file")
  for (const name of stepFiles) {
    const rel = `etapes/${name}`
    const m = /^(\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.mdx$/.exec(name)
    if (!m) {
      err("schema", rel, "a step file is named NN-<slug>.mdx (two digits)")
      continue
    }
    const order = m[1]!
    if (orders.has(order)) err("schema", rel, `order ${order} is already used by ${orders.get(order)}`)
    orders.set(order, rel)
    let source: string
    try {
      source = readText(rel)
    } catch (e) {
      err("limit", rel, (e as Error).message)
      continue
    }
    const fm = splitFrontMatter(source)
    if (!fm) {
      err("schema", rel, "front matter (--- block) is missing")
      continue
    }
    let parsed
    try {
      parsed = StepHeader.safeParse(parseYaml(fm.yaml))
    } catch (e) {
      err("schema", rel, `invalid YAML: ${(e as Error).message}`)
      continue
    }
    if (!parsed.success) {
      err("schema", rel, zodMessage(parsed.error))
      continue
    }
    if (ids.has(parsed.data.id)) err("schema", rel, `step id "${parsed.data.id}" is already used by ${ids.get(parsed.data.id)}`)
    ids.set(parsed.data.id, rel)
    const compiled = compileMdx(fm.body)
    for (const i of compiled.issues) err("mdx", rel, `line ${i.line}: ${i.message}`)
    steps.push({ index: steps.length, order, file: rel, header: parsed.data, body: fm.body, tree: compiled.tree })
  }

  return {
    course: { dir, header, rules, steps, hasChecksDir: exists("checks"), readText, exists, resolveRef },
    issues,
  }
}

/** Loads a course folder or throws `CourseLoadError` listing every problem. Nothing in the folder is executed. */
export function loadCourse(dir: string): LoadedCourse {
  const { course, issues } = readCourse(dir)
  if (!course || issues.some((i) => i.severity === "error")) throw new CourseLoadError(issues)
  return course
}

/** Reads `exemples-reponses/<step id>.yaml`. `undefined` file = none exists. */
export function readExamples(course: LoadedCourse, stepId: string): { file?: ExampleFile; issues: Issue[] } {
  const rel = `exemples-reponses/${stepId}.yaml`
  if (!course.exists(rel)) return { issues: [] }
  try {
    const parsed = ExampleFile.safeParse(parseYaml(course.readText(rel)))
    if (!parsed.success) return { issues: [{ severity: "error", code: "examples", where: rel, message: zodMessage(parsed.error) }] }
    const issues: Issue[] = []
    if (parsed.data.step !== stepId) issues.push({ severity: "error", code: "examples", where: rel, message: `"step" is "${parsed.data.step}", expected "${stepId}"` })
    const seen = new Set<string>()
    for (const c of parsed.data.cases) {
      if (seen.has(c.id)) issues.push({ severity: "error", code: "examples", where: rel, message: `case id "${c.id}" is used twice` })
      seen.add(c.id)
    }
    return { file: parsed.data, issues }
  } catch (e) {
    return { issues: [{ severity: "error", code: "examples", where: rel, message: (e as Error).message }] }
  }
}
