/** Rule patterns (AIP-7 §Rules, "Pattern" and "Precision"). Pure. */

import { parseTargetId, TARGET_SPACES } from "../../permissions/target-id.js"
import type { ParsedPattern } from "./types.js"

/** True when `value` has a `<prefix>:` before its first `/` that is not a known space. */
export function isUnknownSpace(value: string): boolean {
  const colon = value.indexOf(":")
  if (colon <= 0) return false
  const slash = value.indexOf("/")
  if (slash >= 0 && slash < colon) return false
  const prefix = value.slice(0, colon)
  return !Object.values(TARGET_SPACES).some(space => space.prefix === prefix)
}

/** A target name that rules cannot name (AIP-7: only steps 4 and 5 apply to it). */
export function isUnnameable(target: string): boolean {
  return /[()[\]]/.test(target)
}

/** Parse a pattern, or throw an Error naming the problem. */
export function parsePattern(text: string): ParsedPattern {
  let head = text
  let glob: string | undefined
  const paren = head.indexOf("(")
  if (paren >= 0) {
    if (!head.endsWith(")")) throw new Error(`pattern "${text}": "(" without a closing ")" at the end`)
    glob = head.slice(paren + 1, -1)
    head = head.slice(0, paren)
  }
  let field: string | undefined
  let fieldValue: string | undefined
  const bracket = head.indexOf("[")
  if (bracket >= 0) {
    if (!head.endsWith("]")) throw new Error(`pattern "${text}": "[" without a closing "]" before the glob`)
    const inner = head.slice(bracket + 1, -1)
    if (/[[\]]/.test(inner)) throw new Error(`pattern "${text}": one [field] at most`)
    const eq = inner.indexOf("=")
    field = eq < 0 ? inner : inner.slice(0, eq)
    if (eq >= 0) fieldValue = inner.slice(eq + 1)
    if (field === "") throw new Error(`pattern "${text}": empty field name`)
    head = head.slice(0, bracket)
  }
  let globStar = false
  if (glob !== undefined) {
    const star = glob.indexOf("*")
    if (star >= 0) {
      if (star !== glob.length - 1) throw new Error(`pattern "${text}": a glob takes one "*", at its end`)
      globStar = true
      glob = glob.slice(0, -1)
    }
  }

  let toolKind: ParsedPattern["toolKind"]
  let toolValue = head
  let understood = true
  let T: number
  let L = 0
  if (head === "*") {
    toolKind = "any"
    T = 1
  } else if (head.startsWith("category:")) {
    toolValue = head.slice("category:".length)
    if (toolValue === "") throw new Error(`pattern "${text}": empty category`)
    toolKind = "category"
    T = 2
  } else {
    const stars = head.split("*").length - 1
    if (stars > 1 || (stars === 1 && !head.endsWith("*"))) {
      throw new Error(`pattern "${text}": one "*" at most, at the end of the target part`)
    }
    if (stars === 1) {
      toolKind = "prefix"
      toolValue = head.slice(0, -1)
      T = 3
      L = toolValue.length
    } else {
      toolKind = "exact"
      T = 4
      L = head.length
    }
    if (isUnknownSpace(head)) understood = false
    else if (toolKind === "exact" && parseTargetId(head) === undefined) {
      throw new Error(`pattern "${text}": "${head}" is not a target id`)
    }
  }
  const F = field === undefined ? 0 : fieldValue === undefined ? 1 : 2
  const G = glob === undefined ? 0 : globStar ? 1 : 2
  const N = glob === undefined ? 0 : glob.length
  return {
    text,
    toolKind,
    toolValue,
    understood,
    ...(field !== undefined ? { field } : {}),
    ...(fieldValue !== undefined ? { fieldValue } : {}),
    ...(glob !== undefined ? { glob, globStar } : {}),
    precision: [T, L, F, G, N],
  }
}

/** Compare two precisions left to right: positive when `a` is the more precise. */
export function comparePrecision(a: ParsedPattern["precision"], b: ParsedPattern["precision"]): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!
  }
  return 0
}

function fieldPresent(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === "object") return Object.keys(value as object).length > 0
  return true
}

/** What a pattern is matched against. */
export interface PatternSubject {
  /** The key looked up: the target, or `action:<id>`, or `policy:<name>`. */
  key: string
  category?: string | undefined
  categoryVerified?: boolean | undefined
  matchString?: string | undefined
  uncertain?: { raw: string; words: string; nameHidden: boolean } | undefined
  input?: Record<string, unknown> | undefined
}

export function patternMatches(pattern: ParsedPattern, subject: PatternSubject, ignoreGlob = false, ignoreField = false): boolean {
  if (!pattern.understood) return false
  if (ignoreGlob && pattern.glob !== undefined) return false
  switch (pattern.toolKind) {
    case "any":
      break
    case "category":
      if (subject.category !== pattern.toolValue) return false
      break
    case "exact":
      if (subject.key !== pattern.toolValue) return false
      break
    case "prefix":
      if (!subject.key.startsWith(pattern.toolValue)) return false
      break
  }
  if (pattern.field !== undefined && !ignoreField) {
    const input = subject.input
    const value = input !== undefined && Object.hasOwn(input, pattern.field) ? input[pattern.field] : undefined
    if (pattern.fieldValue === undefined) {
      if (!fieldPresent(value)) return false
    } else if ((typeof value !== "string" && typeof value !== "number") || String(value) !== pattern.fieldValue) {
      return false
    }
  }
  if (pattern.glob !== undefined) {
    const text = subject.matchString
    const unsure = subject.uncertain
    if (unsure !== undefined) {
      // A part that could not be read with certainty: the rule plays when the program it names appears anywhere in it; a pattern with no literal name plays always.
      // The one exception is a part that wrote a name in a way that was not decoded (`$'zz\x63ible'`): the name cannot be ruled out, so every rule plays.
      const name = /^\S*/.exec(pattern.glob)![0]
      if (name !== "" && !unsure.nameHidden && !unsure.raw.includes(name) && !unsure.words.includes(name)) return false
    } else if (text === undefined) return false
    else if (pattern.globStar === true ? !text.startsWith(pattern.glob) : text !== pattern.glob) return false
  }
  return true
}
