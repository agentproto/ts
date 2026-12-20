import { readdir, readFile, realpath, stat } from "node:fs/promises"
import type { Dirent } from "node:fs"
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import { parseWhen, type DecisionWhen } from "@agentproto/decision"
import { parse } from "yaml"
import { rulesDigest } from "./digest.js"
import {
  parsePatternDirective,
  project,
  resolveRegexFromFact,
  resolveStringFactList,
  validateRegexPattern,
} from "./signals.js"
import type { Projection } from "./signals.js"
import type { AbstainPolicy, Disposition } from "./dispositions.js"

export type RuleFamily = "structural" | "semantic"
export type RuleOutcome = "fault" | "ok"
export type Mode = "off" | "shadow" | "warn" | "enforce"

export interface RuleFires {
  min: number
  signals: string[]
}

export interface LoadedRule {
  path: string
  id: string
  version: string
  family: RuleFamily
  when?: DecisionWhen
  outcome?: RuleOutcome
  fires?: RuleFires
  dispositions?: Disposition[]
  on_abstain?: AbstainPolicy
  correction?: string
}

interface LoadedPatternFile {
  name: string
  patterns: string[]
  directives?: string[]
}

interface LoadedCaseFile {
  path: string
  bytes: Uint8Array
}

interface RulesManifest {
  id: string
  version: string
  rules: string[]
  seam?: string
  question?: Record<string, unknown>
  budget?: { maxLatencyMs?: number }
  maxFpRateUpper95?: number
  modes?: Record<string, Mode>
  patterns?: string
  cases?: string
  digest?: string
}

export interface RulesPack {
  /** Digest computed from loaded pack files. */
  digest?: string
  manifest: RulesManifest
  rules: LoadedRule[]
  patterns: LoadedPatternFile[]
  cases: LoadedCaseFile[]
}

export type LoadResult =
  | { ok: true; pack: RulesPack; digest: string }
  | { ok: false; errors: string[] }

const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const DISPOSITIONS: readonly Disposition[] = ["pass", "annotate", "rewrite", "hold", "redirect", "block"]
const ABSTAIN_BEHAVIORS: readonly AbstainPolicy[] = ["pass-counted", "escalate", "hold"]
const MODES: readonly Mode[] = ["off", "shadow", "warn", "enforce"]
const FAMILIES: readonly RuleFamily[] = ["structural", "semantic"]
const OUTCOMES: readonly RuleOutcome[] = ["fault", "ok"]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const MANIFEST_KEYS = new Set([
  "id",
  "version",
  "rules",
  "seam",
  "question",
  "budget",
  "maxFpRateUpper95",
  "modes",
  "patterns",
  "cases",
  "digest",
])
const RULE_KEYS = new Set([
  "id",
  "version",
  "family",
  "when",
  "outcome",
  "fires",
  "dispositions",
  "on_abstain",
  "correction",
])
const FIRES_KEYS = new Set(["min", "signals"])
const BUDGET_KEYS = new Set(["maxLatencyMs"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.includes(value as T)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT"
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (rel === "") return true
  if (isAbsolute(rel)) return false
  return rel.split(sep)[0] !== ".."
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeRelativePath(input: string, label: string, errors: string[]): string | null {
  if (input.trim() === "") {
    errors.push(`${label}: path must not be empty`)
    return null
  }
  const slashPath = input.replace(/\\/g, "/")
  if (isAbsolute(slashPath) || /^[A-Za-z]:\//.test(slashPath)) {
    errors.push(`${label}: path "${input}" must be relative`)
    return null
  }
  const normalized = posix.normalize(slashPath).replace(/\/+$/, "")
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    errors.push(`${label}: path "${input}" escapes the pack directory`)
    return null
  }
  return normalized
}

function globToRegExp(pattern: string): RegExp {
  let source = "^"
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === undefined) continue
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++
        if (pattern[i + 1] === "/") {
          i++
          source += "(?:.*/)?"
        } else {
          source += ".*"
        }
      } else {
        source += "[^/]*"
      }
    } else if (ch === "?") {
      source += "[^/]"
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      source += `\\${ch}`
    } else {
      source += ch
    }
  }
  return new RegExp(`${source}$`)
}

function staticGlobPrefix(pattern: string): string {
  const fixed: string[] = []
  for (const segment of pattern.split("/")) {
    if (/[*?]/.test(segment)) break
    fixed.push(segment)
  }
  return fixed.join("/")
}

interface ManifestParse {
  manifest: RulesManifest | null
  rules: string[] | null
  patterns: string | null
  cases: string | null
  digest: string | null
}

function parseManifest(raw: unknown, errors: string[]): ManifestParse {
  if (!isPlainObject(raw)) {
    errors.push("manifest.yaml: expected a YAML mapping")
    return { manifest: null, rules: null, patterns: null, cases: null, digest: null }
  }

  let valid = true
  const fail = (message: string): void => {
    errors.push(`manifest.yaml: ${message}`)
    valid = false
  }

  for (const key of Object.keys(raw)) {
    if (!MANIFEST_KEYS.has(key)) fail(`unknown field "${key}"`)
  }

  let id: string | undefined
  if (raw.id === undefined) fail('missing required field "id"')
  else if (typeof raw.id !== "string" || !KEBAB_CASE.test(raw.id)) fail('field "id" must be a kebab-case string')
  else id = raw.id

  let version: string | undefined
  if (raw.version === undefined) fail('missing required field "version"')
  else if (typeof raw.version !== "string" || !STRICT_SEMVER.test(raw.version)) {
    fail('field "version" must be strict semver MAJOR.MINOR.PATCH')
  } else version = raw.version

  let ruleEntries: string[] | null = null
  if (raw.rules === undefined) {
    fail('missing required field "rules"')
  } else if (!Array.isArray(raw.rules)) {
    fail('field "rules" must be an array of relative paths or globs')
  } else {
    let entriesValid = true
    const entries: string[] = []
    for (const [index, entry] of raw.rules.entries()) {
      if (typeof entry !== "string" || entry.trim() === "") {
        fail(`field "rules[${index}]" must be a non-empty string`)
        entriesValid = false
      } else {
        entries.push(entry)
      }
    }
    if (entriesValid) ruleEntries = entries
  }

  let seam: string | undefined
  if (raw.seam !== undefined) {
    if (typeof raw.seam !== "string") fail('field "seam" must be a string')
    else seam = raw.seam
  }

  let question: Record<string, unknown> | undefined
  if (raw.question !== undefined) {
    if (!isPlainObject(raw.question)) fail('field "question" must be an object')
    else question = raw.question
  }

  let budget: { maxLatencyMs?: number } | undefined
  if (raw.budget !== undefined) {
    if (!isPlainObject(raw.budget)) {
      fail('field "budget" must be an object')
    } else {
      let budgetValid = true
      for (const key of Object.keys(raw.budget)) {
        if (!BUDGET_KEYS.has(key)) {
          fail(`unknown field "budget.${key}"`)
          budgetValid = false
        }
      }
      let maxLatencyMs: number | undefined
      if ("maxLatencyMs" in raw.budget) {
        const value = raw.budget.maxLatencyMs
        if (typeof value !== "number" || !Number.isFinite(value)) {
          fail('field "budget.maxLatencyMs" must be a number')
          budgetValid = false
        } else {
          maxLatencyMs = value
        }
      }
      if (budgetValid) budget = maxLatencyMs === undefined ? {} : { maxLatencyMs }
    }
  }

  let maxFpRateUpper95: number | undefined
  if (raw.maxFpRateUpper95 !== undefined) {
    const value = raw.maxFpRateUpper95
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      fail('field "maxFpRateUpper95" must be a number between 0 and 1')
    } else {
      maxFpRateUpper95 = value
    }
  }

  let modes: Record<string, Mode> | undefined
  if (raw.modes !== undefined) {
    if (!isPlainObject(raw.modes)) {
      fail('field "modes" must be an object')
    } else {
      let modesValid = true
      const modeValues: Record<string, Mode> = {}
      for (const [key, value] of Object.entries(raw.modes)) {
        if (isOneOf(value, MODES)) modeValues[key] = value
        else {
          fail(`field "modes.${key}" must be one of ${MODES.join(", ")}`)
          modesValid = false
        }
      }
      if (modesValid) modes = modeValues
    }
  }

  let patterns: string | undefined
  if (raw.patterns !== undefined) {
    if (typeof raw.patterns !== "string" || raw.patterns.trim() === "") {
      fail('field "patterns" must be a relative directory path')
    } else {
      patterns = raw.patterns
    }
  }

  let cases: string | undefined
  if (raw.cases !== undefined) {
    if (typeof raw.cases !== "string" || raw.cases.trim() === "") {
      fail('field "cases" must be a relative directory path')
    } else {
      cases = raw.cases
    }
  }

  let digest: string | undefined
  if (raw.digest !== undefined) {
    if (typeof raw.digest !== "string") fail('field "digest" must be a string')
    else digest = raw.digest
  }

  if (!valid || id === undefined || version === undefined || ruleEntries === null) {
    return {
      manifest: null,
      rules: ruleEntries,
      patterns: patterns ?? null,
      cases: cases ?? null,
      digest: digest ?? null,
    }
  }

  const manifest: RulesManifest = { id, version, rules: ruleEntries }
  if (seam !== undefined) manifest.seam = seam
  if (question !== undefined) manifest.question = question
  if (budget !== undefined) manifest.budget = budget
  if (maxFpRateUpper95 !== undefined) manifest.maxFpRateUpper95 = maxFpRateUpper95
  if (modes !== undefined) manifest.modes = modes
  if (patterns !== undefined) manifest.patterns = patterns
  if (cases !== undefined) manifest.cases = cases
  if (digest !== undefined) manifest.digest = digest
  return {
    manifest,
    rules: ruleEntries,
    patterns: patterns ?? null,
    cases: cases ?? null,
    digest: digest ?? null,
  }
}

function parseRule(path: string, bytes: Uint8Array, errors: string[]): LoadedRule | null {
  let raw: unknown
  try {
    raw = parse(Buffer.from(bytes).toString("utf8"))
  } catch (err) {
    errors.push(`${path}: invalid YAML: ${errorMessage(err)}`)
    return null
  }
  if (!isPlainObject(raw)) {
    errors.push(`${path}: expected a YAML mapping`)
    return null
  }

  let valid = true
  const fail = (message: string): void => {
    errors.push(`${path}: ${message}`)
    valid = false
  }

  for (const key of Object.keys(raw)) {
    if (!RULE_KEYS.has(key)) fail(`unknown field "${key}"`)
  }

  let id: string | undefined
  if (raw.id === undefined) fail('missing required field "id"')
  else if (typeof raw.id !== "string" || raw.id.trim() === "") fail('field "id" must be a non-empty string')
  else id = raw.id

  let version: string | undefined
  if (raw.version === undefined) fail('missing required field "version"')
  else if (typeof raw.version !== "string" || !STRICT_SEMVER.test(raw.version)) {
    fail('field "version" must be strict semver MAJOR.MINOR.PATCH')
  } else version = raw.version

  let family: RuleFamily | undefined
  if (raw.family === undefined) fail('missing required field "family"')
  else if (!isOneOf(raw.family, FAMILIES)) fail(`field "family" must be one of ${FAMILIES.join(", ")}`)
  else family = raw.family

  let when: DecisionWhen | undefined
  if (raw.when !== undefined) {
    const parsed = parseWhen(raw.when)
    if (parsed.ok) when = parsed.when
    else fail(`field "when" is invalid: ${parsed.errors.join("; ")}`)
  } else if (family === "structural") {
    fail('missing required field "when" for a structural rule')
  }
  if (family === "semantic" && raw.when !== undefined) {
    fail('field "when" is only allowed on structural rules')
  }

  let outcome: RuleOutcome | undefined
  if (raw.outcome !== undefined) {
    if (!isOneOf(raw.outcome, OUTCOMES)) {
      fail(`field "outcome" must be one of ${OUTCOMES.join(", ")}`)
    } else {
      outcome = raw.outcome
    }
  }

  let fires: RuleFires | undefined
  if (raw.fires !== undefined) {
    if (!isPlainObject(raw.fires)) {
      fail('field "fires" must be an object')
    } else {
      let firesValid = true
      for (const key of Object.keys(raw.fires)) {
        if (!FIRES_KEYS.has(key)) {
          fail(`unknown field "fires.${key}"`)
          firesValid = false
        }
      }
      let min: number | undefined
      if (!("min" in raw.fires)) {
        fail('field "fires" is missing required field "min"')
        firesValid = false
      } else if (
        typeof raw.fires.min !== "number" ||
        !Number.isInteger(raw.fires.min) ||
        raw.fires.min < 1
      ) {
        fail('field "fires.min" must be an integer >= 1')
        firesValid = false
      } else {
        min = raw.fires.min
      }
      let signals: string[] | undefined
      if (!("signals" in raw.fires)) {
        fail('field "fires" is missing required field "signals"')
        firesValid = false
      } else if (!Array.isArray(raw.fires.signals)) {
        fail('field "fires.signals" must be an array of strings')
        firesValid = false
      } else {
        let signalsValid = true
        const values: string[] = []
        for (const signal of raw.fires.signals) {
          if (typeof signal !== "string") {
            fail('field "fires.signals" must contain only strings')
            signalsValid = false
          } else {
            values.push(signal)
          }
        }
        if (signalsValid) signals = values
      }
      if (firesValid && min !== undefined && signals !== undefined) fires = { min, signals }
    }
  }

  let dispositions: Disposition[] | undefined
  if (raw.dispositions !== undefined) {
    if (!Array.isArray(raw.dispositions)) {
      fail('field "dispositions" must be an array')
    } else {
      let dispositionsValid = true
      const values: Disposition[] = []
      for (const value of raw.dispositions) {
        if (isOneOf(value, DISPOSITIONS)) values.push(value)
        else {
          fail(`field "dispositions" contains invalid value ${String(value)}`)
          dispositionsValid = false
        }
      }
      if (dispositionsValid) dispositions = values
    }
  }

  let onAbstain: AbstainPolicy | undefined
  if (raw.on_abstain !== undefined) {
    if (!isOneOf(raw.on_abstain, ABSTAIN_BEHAVIORS)) {
      fail(`field "on_abstain" must be one of ${ABSTAIN_BEHAVIORS.join(", ")}`)
    } else {
      onAbstain = raw.on_abstain
    }
  }

  let correction: string | undefined
  if (raw.correction !== undefined) {
    if (typeof raw.correction !== "string") fail('field "correction" must be a string')
    else correction = raw.correction
  }

  if (!valid || id === undefined || version === undefined || family === undefined) return null
  const rule: LoadedRule = { path, id, version, family }
  if (when !== undefined) rule.when = when
  if (outcome !== undefined) rule.outcome = outcome
  if (fires !== undefined) rule.fires = fires
  if (dispositions !== undefined) rule.dispositions = dispositions
  if (onAbstain !== undefined) rule.on_abstain = onAbstain
  if (correction !== undefined) rule.correction = correction
  return rule
}

async function walkFiles(
  startAbs: string,
  relPrefix: string,
  label: string,
  errors: string[],
): Promise<string[]> {
  const out: string[] = []
  async function walk(absDir: string, relDir: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch (err) {
      errors.push(`${label}: cannot read directory "${relDir || "."}": ${errorMessage(err)}`)
      return
    }
    entries.sort((a, b) => comparePaths(a.name, b.name))
    for (const entry of entries) {
      const abs = join(absDir, entry.name)
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name
      if (entry.isDirectory()) await walk(abs, rel)
      else if (entry.isFile()) out.push(rel)
    }
  }
  await walk(startAbs, relPrefix)
  return out.sort(comparePaths)
}

async function readPackFile(
  root: string,
  rel: string,
  label: string,
  errors: string[],
): Promise<Uint8Array | null> {
  const abs = resolve(root, rel)
  if (!isInside(root, abs)) {
    errors.push(`${label}: path "${rel}" escapes the pack directory`)
    return null
  }
  let target: string
  try {
    target = await realpath(abs)
  } catch (err) {
    if (isNotFound(err)) errors.push(`${label}: declared file "${rel}" does not exist`)
    else errors.push(`${label}: cannot access "${rel}": ${errorMessage(err)}`)
    return null
  }
  if (!isInside(root, target)) {
    errors.push(`${label}: path "${rel}" resolves outside the pack directory`)
    return null
  }
  try {
    return new Uint8Array(await readFile(target))
  } catch (err) {
    errors.push(`${label}: cannot read "${rel}": ${errorMessage(err)}`)
    return null
  }
}

async function resolvePackDirectory(
  root: string,
  relDir: string,
  label: string,
  errors: string[],
): Promise<string | null> {
  const abs = resolve(root, relDir)
  if (!isInside(root, abs)) {
    errors.push(`${label}: path "${relDir}" escapes the pack directory`)
    return null
  }
  let target: string
  try {
    target = await realpath(abs)
  } catch (err) {
    if (isNotFound(err)) errors.push(`${label}: declared directory "${relDir}" does not exist`)
    else errors.push(`${label}: cannot access "${relDir}": ${errorMessage(err)}`)
    return null
  }
  if (!isInside(root, target)) {
    errors.push(`${label}: path "${relDir}" resolves outside the pack directory`)
    return null
  }
  try {
    const info = await stat(target)
    if (!info.isDirectory()) {
      errors.push(`${label}: "${relDir}" is not a directory`)
      return null
    }
  } catch (err) {
    errors.push(`${label}: cannot read "${relDir}": ${errorMessage(err)}`)
    return null
  }
  return target
}

async function readPackFileOnce(
  root: string,
  path: string,
  label: string,
  errors: string[],
  loadedFiles: Map<string, Uint8Array>,
): Promise<Uint8Array | null> {
  const cached = loadedFiles.get(path)
  if (cached !== undefined) return cached
  const bytes = await readPackFile(root, path, label, errors)
  if (bytes !== null) loadedFiles.set(path, bytes)
  return bytes
}

async function loadRules(
  root: string,
  entries: string[],
  errors: string[],
  loadedFiles: Map<string, Uint8Array>,
): Promise<{ rules: LoadedRule[] }> {
  const rules: LoadedRule[] = []
  const seenIds = new Map<string, string>()
  const seenPaths = new Set<string>()

  for (const entry of entries) {
    let paths: string[]
    if (/[*?]/.test(entry)) {
      const pattern = normalizeRelativePath(entry, "rules", errors)
      if (pattern === null) continue
      const matcher = globToRegExp(pattern)
      const prefix = staticGlobPrefix(pattern)
      let startAbs = root
      if (prefix !== "") {
        const resolvedPrefix = await resolvePackDirectory(root, prefix, "rules", errors)
        if (resolvedPrefix === null) {
          errors.push(`rules: no files matched "${entry}"`)
          continue
        }
        startAbs = resolvedPrefix
      }
      const matches = (await walkFiles(startAbs, prefix, "rules", errors)).filter(path =>
        matcher.test(path),
      )
      if (matches.length === 0) {
        errors.push(`rules: no files matched "${entry}"`)
        continue
      }
      paths = matches.sort(comparePaths)
    } else {
      const normalized = normalizeRelativePath(entry, "rules", errors)
      if (normalized === null) continue
      paths = [normalized]
    }

    for (const path of paths) {
      if (seenPaths.has(path)) continue
      seenPaths.add(path)
      const bytes = await readPackFileOnce(root, path, "rules", errors, loadedFiles)
      if (bytes === null) continue
      const rule = parseRule(path, bytes, errors)
      if (rule === null) continue
      const previous = seenIds.get(rule.id)
      if (previous !== undefined) {
        errors.push(`${path}: duplicate rule id "${rule.id}" (already defined in ${previous})`)
      } else {
        seenIds.set(rule.id, path)
      }
      rules.push(rule)
    }
  }

  return { rules }
}

interface PatternLoadMeta {
  name: string
  source: "text" | "attachments"
  attachmentKind?: string
  ignoreQuotes: boolean
}

function patternMeta(file: LoadedPatternFile): PatternLoadMeta {
  let source: "text" | "attachments" = "text"
  let attachmentKind: string | undefined
  let ignoreQuotes = false
  for (const raw of file.directives ?? []) {
    const directive = parsePatternDirective(raw)
    if (directive?.kind === "ignore-quotes") ignoreQuotes = true
    if (directive?.kind === "source") {
      source = "attachments"
      attachmentKind = directive.attachmentKind
    }
  }
  const meta: PatternLoadMeta = { name: file.name, source, ignoreQuotes }
  if (attachmentKind !== undefined) meta.attachmentKind = attachmentKind
  return meta
}

type LoadedPatternFileWithPath = LoadedPatternFile & { path: string }

function parsePatterns(
  path: string,
  bytes: Uint8Array,
  errors: string[],
  projection: Projection,
  boundedFacts: Projection["facts"],
): LoadedPatternFileWithPath {
  const name = basename(path, extname(path))
  const lines = Buffer.from(bytes).toString("utf8").split(/\r?\n/)
  const patterns: string[] = []
  const directives: string[] = []
  let seenPattern = false
  let requireWordsFact: string | undefined
  let requirePhrasesFact: string | undefined
  let unlessListedFact: string | undefined
  let regexFromFact: string | undefined
  let aloneCompanion: string | undefined
  for (const line of lines) {
    const value = line.trim()
    if (value === "") continue
    if (value.startsWith("#!")) {
      if (seenPattern) {
        errors.push(`${path}: directive "${value}" must appear before the first pattern`)
        continue
      }
      const directive = parsePatternDirective(value)
      if (directive === undefined) {
        errors.push(`${path}: unknown directive "${value}"`)
        continue
      }
      if (directive.kind === "require-words") {
        if (requirePhrasesFact !== undefined || unlessListedFact !== undefined) {
          errors.push(`${path}: require-words cannot be combined with #! require-phrases or #! unless-listed`)
          continue
        }
        if (requireWordsFact !== undefined && requireWordsFact !== directive.fact) {
          errors.push(`${path}: conflicting require-words facts "${requireWordsFact}" and "${directive.fact}"`)
          continue
        }
        requireWordsFact = directive.fact
      }
      if (directive.kind === "require-phrases") {
        if (requireWordsFact !== undefined || regexFromFact !== undefined || unlessListedFact !== undefined) {
          errors.push(`${path}: require-phrases cannot be combined with #! require-words, #! regex-from or #! unless-listed`)
          continue
        }
        if (requirePhrasesFact !== undefined && requirePhrasesFact !== directive.fact) {
          errors.push(`${path}: conflicting require-phrases facts "${requirePhrasesFact}" and "${directive.fact}"`)
          continue
        }
        requirePhrasesFact = directive.fact
      }
      if (directive.kind === "unless-listed") {
        if (requireWordsFact !== undefined || regexFromFact !== undefined || requirePhrasesFact !== undefined) {
          errors.push(`${path}: unless-listed cannot be combined with #! require-words, #! regex-from or #! require-phrases`)
          continue
        }
        if (unlessListedFact !== undefined && unlessListedFact !== directive.fact) {
          errors.push(`${path}: conflicting unless-listed facts "${unlessListedFact}" and "${directive.fact}"`)
          continue
        }
        unlessListedFact = directive.fact
      }
      if (directive.kind === "regex-from") {
        if (regexFromFact !== undefined && regexFromFact !== directive.fact) {
          errors.push(`${path}: conflicting regex-from facts "${regexFromFact}" and "${directive.fact}"`)
          continue
        }
        regexFromFact = directive.fact
      }
      if (directive.kind === "alone") {
        if (aloneCompanion !== undefined && aloneCompanion !== directive.companion) {
          errors.push(`${path}: conflicting alone companions "${aloneCompanion}" and "${directive.companion}"`)
          continue
        }
        aloneCompanion = directive.companion
      }
      directives.push(value)
      continue
    }
    if (value.startsWith("#")) continue
    seenPattern = true
    patterns.push(value)
  }
  if (directives.some(d => parsePatternDirective(d)?.kind === "regex")) {
    for (const pattern of patterns) {
      const problem = validateRegexPattern(pattern)
      if (problem !== undefined) errors.push(`${path}: pattern "${pattern}": ${problem}`)
    }
  }
  if (requireWordsFact !== undefined && patterns.length > 0) {
    errors.push(`${path}: require-words pattern files must not contain pattern lines`)
  }
  if (requirePhrasesFact !== undefined && patterns.length > 0) {
    errors.push(`${path}: require-phrases pattern files must not contain pattern lines`)
  }
  if (unlessListedFact !== undefined && patterns.length === 0) {
    errors.push(`${path}: unless-listed pattern files must contain pattern lines`)
  }
  if (regexFromFact !== undefined && patterns.length > 0) {
    errors.push(`${path}: regex-from pattern files must not contain pattern lines`)
  }
  if (
    regexFromFact !== undefined &&
    directives.some(d => parsePatternDirective(d)?.kind === "regex")
  ) {
    errors.push(`${path}: regex-from cannot be combined with #! regex: true`)
  }
  if (regexFromFact !== undefined && requireWordsFact !== undefined) {
    errors.push(`${path}: regex-from cannot be combined with #! require-words: ${requireWordsFact}`)
  }
  if (regexFromFact !== undefined && requirePhrasesFact !== undefined) {
    errors.push(`${path}: regex-from cannot be combined with #! require-phrases: ${requirePhrasesFact}`)
  }
  if (regexFromFact !== undefined && unlessListedFact !== undefined) {
    errors.push(`${path}: regex-from cannot be combined with #! unless-listed: ${unlessListedFact}`)
  }
  const file: LoadedPatternFileWithPath = { name, patterns, directives, path }
  if (regexFromFact !== undefined) {
    const rawFacts = isRecord(projection) ? projection.facts : undefined
    const resolved = resolveRegexFromFact(path, regexFromFact, rawFacts, boundedFacts)
    errors.push(...resolved.errors)
    if (resolved.errors.length === 0) {
      for (const [index, line] of resolved.lines.entries()) {
        const problem = validateRegexPattern(line)
        if (problem !== undefined) {
          errors.push(`${path}: regex-from fact "${regexFromFact}" entry ${index}: "${line}": ${problem}`)
        }
      }
    }
  }
  // Like regex-from: validate a supplied fact at load, but let an absent fact
  // through so packs stay loadable and replay can supply facts per case.
  if (requirePhrasesFact !== undefined) {
    const rawFacts = isRecord(projection) ? projection.facts : undefined
    const resolved = resolveStringFactList(path, "require-phrases", requirePhrasesFact, rawFacts, boundedFacts)
    errors.push(...resolved.errors)
  }
  if (unlessListedFact !== undefined) {
    const rawFacts = isRecord(projection) ? projection.facts : undefined
    const resolved = resolveStringFactList(path, "unless-listed", unlessListedFact, rawFacts, boundedFacts)
    errors.push(...resolved.errors)
  }
  return file
}

async function loadPatterns(
  root: string,
  relDir: string,
  errors: string[],
  loadedFiles: Map<string, Uint8Array>,
  projection: Projection,
  boundedFacts: Projection["facts"],
): Promise<{ patterns: LoadedPatternFile[] }> {
  const normalized = normalizeRelativePath(relDir, "patterns", errors)
  if (normalized === null) return { patterns: [] }
  const target = await resolvePackDirectory(root, normalized, "patterns", errors)
  if (target === null) return { patterns: [] }
  const paths = await walkFiles(target, normalized, "patterns", errors)
  const patterns: LoadedPatternFileWithPath[] = []
  for (const path of paths) {
    const bytes = await readPackFileOnce(root, path, "patterns", errors, loadedFiles)
    if (bytes === null) continue
    patterns.push(parsePatterns(path, bytes, errors, projection, boundedFacts))
  }
  const names = new Map<string, string>()
  for (const file of patterns) {
    const previous = names.get(file.name)
    if (previous !== undefined) {
      errors.push(`${file.path}: duplicate pattern file name "${file.name}" (also defined in ${previous})`)
    } else {
      names.set(file.name, file.path)
    }
  }
  const byName = new Map<string, { meta: PatternLoadMeta; path: string }>()
  for (const file of patterns) {
    // Last occurrence wins for signal computation; keep that for static checks too.
    byName.set(file.name, { meta: patternMeta(file), path: file.path })
  }
  for (const file of patterns) {
    for (const raw of file.directives ?? []) {
      const directive = parsePatternDirective(raw)
      if (directive?.kind !== "alone") continue
      const companion = byName.get(directive.companion)
      if (companion === undefined) {
        errors.push(`${file.path}: alone companion "${directive.companion}" does not exist`)
        continue
      }
      const self = byName.get(file.name)!.meta
      if (
        self.source !== companion.meta.source ||
        self.attachmentKind !== companion.meta.attachmentKind ||
        self.ignoreQuotes !== companion.meta.ignoreQuotes
      ) {
        errors.push(
          `${file.path}: alone companion "${directive.companion}" must use the same source and ignore-quotes settings`,
        )
      }
    }
  }
  return { patterns: patterns.map(({ path: _path, ...file }) => file) }
}

async function loadCases(
  root: string,
  relDir: string,
  errors: string[],
  loadedFiles: Map<string, Uint8Array>,
): Promise<{ cases: LoadedCaseFile[] }> {
  const normalized = normalizeRelativePath(relDir, "cases", errors)
  if (normalized === null) return { cases: [] }
  const target = await resolvePackDirectory(root, normalized, "cases", errors)
  if (target === null) return { cases: [] }
  const paths = await walkFiles(target, normalized, "cases", errors)
  const cases: LoadedCaseFile[] = []
  for (const path of paths) {
    const bytes = await readPackFileOnce(root, path, "cases", errors, loadedFiles)
    if (bytes === null) continue
    cases.push({ path, bytes })
  }
  return { cases }
}

export async function loadPack(dir: string, projection: Projection = { text: "" }): Promise<LoadResult> {
  const errors: string[] = []
  let root: string
  try {
    root = await realpath(resolve(dir))
  } catch (err) {
    return { ok: false, errors: [`cannot read pack directory "${dir}": ${errorMessage(err)}`] }
  }

  const manifestBytes = await readPackFile(root, "manifest.yaml", "manifest", errors)
  if (manifestBytes === null) return { ok: false, errors }

  let rawManifest: unknown
  try {
    rawManifest = parse(Buffer.from(manifestBytes).toString("utf8"))
  } catch (err) {
    return { ok: false, errors: [`manifest.yaml: invalid YAML: ${errorMessage(err)}`] }
  }

  const parsed = parseManifest(rawManifest, errors)
  const loadedFiles = new Map<string, Uint8Array>([["manifest.yaml", manifestBytes]])

  let rules: LoadedRule[] = []
  if (parsed.rules !== null) {
    const loaded = await loadRules(root, parsed.rules, errors, loadedFiles)
    rules = loaded.rules
  }

  let patterns: LoadedPatternFile[] = []
  if (parsed.patterns !== null) {
    const boundedFacts = project(projection).facts
    const loaded = await loadPatterns(root, parsed.patterns, errors, loadedFiles, projection, boundedFacts)
    patterns = loaded.patterns
  }

  let cases: LoadedCaseFile[] = []
  if (parsed.cases !== null) {
    const loaded = await loadCases(root, parsed.cases, errors, loadedFiles)
    cases = loaded.cases
  }

  if (errors.length > 0) return { ok: false, errors }
  if (parsed.manifest === null) return { ok: false, errors: ["manifest.yaml: invalid manifest"] }

  const digest = rulesDigest(Array.from(loadedFiles, ([path, bytes]) => ({ path, bytes })))
  if (parsed.digest !== null && parsed.digest !== digest) {
    return {
      ok: false,
      errors: [`manifest.yaml: digest mismatch: expected ${parsed.digest}, computed ${digest}`],
    }
  }

  return {
    ok: true,
    pack: { manifest: parsed.manifest, rules, patterns, cases, digest },
    digest,
  }
}
