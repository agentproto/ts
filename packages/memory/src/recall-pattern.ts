/**
 * The AIP-72 section 11 pattern dialect: parse, validate and match.
 *
 * A pattern compiles to a Thompson NFA that is simulated over the text, so
 * matching takes time proportional to states times text length, never more.
 * The built-in `RegExp` never runs a pattern. It is only asked whether ONE
 * code point is in ONE set, which is how this module gets Unicode simple case
 * folding (`iu`: the C and S mappings of CaseFolding.txt), general categories
 * and `White_Space`, from the host's own Unicode data
 * (`process.versions.unicode`).
 *
 * Size: a pattern is at most 256 code points, and a counted quantifier (at
 * most 64) only applies to one character or class, so an automaton stays
 * under 7,000 states.
 */

const MAX_CODE_POINTS = 256
const MAX_COUNT = 64
const CACHE_SIZE = 256

type Test = (cp: number) => boolean
type Assertion = "start" | "end" | "boundary" | "not-boundary"

type Node =
  | { t: "char"; test: Test }
  | { t: "assert"; kind: Assertion }
  | { t: "seq"; items: Node[] }
  | { t: "alt"; options: Node[] }
  | { t: "repeat"; node: Node; min: number; max: number }

type State =
  | { t: "char"; test: Test; next: number }
  | { t: "assert"; kind: Assertion; next: number }
  | { t: "split"; a: number; b: number }
  | { t: "match" }

export interface RecallPattern {
  readonly source: string
  /** Number of automaton states. */
  readonly size: number
  /** Whether the pattern matches anywhere in the text (both put in NFC). */
  test(text: string): boolean
}

/** Why a pattern is invalid. */
export class RecallPatternError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RecallPatternError"
  }
}

const cache = new Map<string, RecallPattern | RecallPatternError>()

/** Compile a pattern (cached, bounded). Throws `RecallPatternError`. */
export function compileRecallPattern(source: string): RecallPattern {
  // Checked before the cache, so a key is never longer than 512 units.
  if (source.length === 0 || source.length > MAX_CODE_POINTS * 2) throw lengthError()
  let entry = cache.get(source)
  if (entry === undefined) {
    try {
      entry = build(source)
    } catch (err) {
      if (!(err instanceof RecallPatternError)) throw err
      entry = err
    }
  } else {
    cache.delete(source)
  }
  cache.set(source, entry)
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string)
  if (entry instanceof RecallPatternError) throw entry
  return entry
}

function lengthError(): RecallPatternError {
  return new RecallPatternError(`a pattern is 1 to ${MAX_CODE_POINTS} code points`)
}

function build(source: string): RecallPattern {
  if ([...source].length > MAX_CODE_POINTS) throw lengthError()
  const normalized = source.normalize("NFC")
  if ([...normalized].length > MAX_CODE_POINTS) throw lengthError()
  const insensitive = normalized.startsWith("(?i)")
  const tree = parse([...(insensitive ? normalized.slice(4) : normalized)], insensitive)

  const states: State[] = [{ t: "match" }]
  const start = emit(tree, 0, states)
  return {
    source,
    size: states.length,
    test: (text) => run(states, start, codePoints(text.normalize("NFC"))),
  }
}

// ── parsing ───────────────────────────────────────────────────────

const META = new Set("\\.*+?()[]{}|^$")
const ESCAPABLE = new Set("\\.*+?()[]{}|^$/-")
const CONTROLS: Readonly<Record<string, number>> = { t: 9, n: 10, r: 13 }

const DIGIT: Test = (cp) => cp >= 48 && cp <= 57
const WORD_RE = /^[\p{L}\p{M}\p{N}_]$/u
const SPACE_RE = /^\p{White_Space}$/u
const WORD: Test = (cp) => WORD_RE.test(String.fromCodePoint(cp))
const SPACE: Test = (cp) => SPACE_RE.test(String.fromCodePoint(cp))
const ANY: Test = (cp) => cp !== 0x0a && cp !== 0x0d && cp !== 0x2028 && cp !== 0x2029
const SETS: Readonly<Record<string, Test>> = {
  d: DIGIT,
  w: WORD,
  s: SPACE,
  D: (cp) => !DIGIT(cp),
  W: (cp) => !WORD(cp),
  S: (cp) => !SPACE(cp),
}

/** A test for code point ranges, under simple case folding when `insensitive`. */
function rangesTest(ranges: readonly (readonly [number, number])[], insensitive: boolean): Test {
  if (!insensitive) return (cp) => ranges.some(([lo, hi]) => cp >= lo && cp <= hi)
  const hex = (cp: number) => `\\u{${cp.toString(16)}}`
  const re = new RegExp(`^[${ranges.map(([lo, hi]) => `${hex(lo)}-${hex(hi)}`).join("")}]$`, "iu")
  return (cp) => re.test(String.fromCodePoint(cp))
}

function parse(chars: readonly string[], insensitive: boolean): Node {
  let at = 0
  const fail = (message: string): never => {
    throw new RecallPatternError(message)
  }
  const literal = (cp: number): Node => ({ t: "char", test: rangesTest([[cp, cp]], insensitive) })

  function alternation(): Node {
    const options = [sequence()]
    while (chars[at] === "|") {
      at++
      options.push(sequence())
    }
    return options.length === 1 ? (options[0] as Node) : { t: "alt", options }
  }

  function sequence(): Node {
    const items: Node[] = []
    while (at < chars.length && chars[at] !== "|" && chars[at] !== ")") items.push(term())
    if (items.length === 0) fail("empty alternative or group")
    return { t: "seq", items }
  }

  function term(): Node {
    const grouped = chars[at] === "("
    const node = atom()
    const q = chars[at]
    let min = 0
    let max = Infinity
    if (q === "*") at++
    else if (q === "+") (min = 1), at++
    else if (q === "?") (max = 1), at++
    else if (q === "{") {
      if (grouped) fail("a counted quantifier does not apply to a group")
      ;[min, max] = counted()
    } else return node
    if (node.t === "assert") fail("a quantifier does not apply to ^, $, \\b or \\B")
    const next = chars[at]
    if (next === "*" || next === "+" || next === "?" || next === "{") fail("a quantifier follows a quantifier")
    return { t: "repeat", node, min, max }
  }

  function counted(): [number, number] {
    const close = chars.indexOf("}", at)
    const match = close < 0 ? null : /^(\d+)(,(\d*))?$/.exec(chars.slice(at + 1, close).join(""))
    if (!match) return fail("malformed counted quantifier")
    at = close + 1
    const min = Number(match[1])
    const max = match[2] === undefined ? min : match[3] === "" ? Infinity : Number(match[3])
    if (min > MAX_COUNT || (max !== Infinity && max > MAX_COUNT)) fail(`a count is at most ${MAX_COUNT}`)
    if (min > max) fail("a count's minimum is above its maximum")
    return [min, max]
  }

  function atom(): Node {
    const c = chars[at++] as string
    if (c === "(") {
      if (chars[at] === "?") {
        if (chars[at + 1] !== ":") fail("unsupported group: only (...), (?:...) and a leading (?i)")
        at += 2
      }
      const inner = alternation()
      if (chars[at] !== ")") fail("unclosed group")
      at++
      return inner
    }
    if (c === "[") return charClass()
    if (c === ".") return { t: "char", test: ANY }
    if (c === "^") return { t: "assert", kind: "start" }
    if (c === "$") return { t: "assert", kind: "end" }
    if (c === "\\") {
      const e = chars[at]
      if (e === "b" || e === "B") {
        at++
        return { t: "assert", kind: e === "b" ? "boundary" : "not-boundary" }
      }
      const escaped = escape()
      return typeof escaped === "number" ? literal(escaped) : { t: "char", test: escaped }
    }
    if (META.has(c)) fail(`'${c}' must be escaped`)
    return literal(c.codePointAt(0) as number)
  }

  /** The escape after a `\`: a code point, or a set. */
  function escape(): number | Test {
    const e = chars[at++]
    if (e === undefined) return fail("trailing backslash")
    if (Object.hasOwn(CONTROLS, e)) return CONTROLS[e] as number
    if (Object.hasOwn(SETS, e)) return SETS[e] as Test
    if (ESCAPABLE.has(e)) return e.codePointAt(0) as number
    return fail(`unsupported escape '\\${e}'`)
  }

  function charClass(): Node {
    const negated = chars[at] === "^"
    if (negated) at++
    const first = at
    const ranges: [number, number][] = []
    const sets: Test[] = []
    const member = (): number | Test => {
      const c = chars[at++] as string
      if (c === "\\") return escape()
      if (c === "[") return fail("'[' must be escaped in a class")
      return c.codePointAt(0) as number
    }
    for (;;) {
      const c = chars[at]
      if (c === undefined) return fail("unclosed class")
      if (c === "]") break
      if (c === "-" && at !== first && chars[at + 1] !== "]") fail("'-' is literal only first or last")
      const low = member()
      // A `-` not followed by `]` makes a range.
      if (chars[at] === "-" && chars[at + 1] !== "]" && chars[at + 1] !== undefined) {
        at++
        const high = member()
        if (typeof low !== "number" || typeof high !== "number") return fail("a set cannot end a range")
        if (high < low) fail("a range ends below its start")
        ranges.push([low, high])
      } else if (typeof low === "number") ranges.push([low, low])
      else sets.push(low)
    }
    if (at === first) fail("empty class")
    at++
    const inRanges = ranges.length > 0 ? rangesTest(ranges, insensitive) : () => false
    const positive: Test = (cp) => inRanges(cp) || sets.some((set) => set(cp))
    return { t: "char", test: negated ? (cp) => !positive(cp) : positive }
  }

  const tree = alternation()
  if (at < chars.length) fail("unmatched ')'")
  return tree
}

// ── automaton ─────────────────────────────────────────────────────

/** Add `node`'s states in front of `next`; returns the entry state. */
function emit(node: Node, next: number, states: State[]): number {
  const add = (state: State): number => states.push(state) - 1
  switch (node.t) {
    case "char":
      return add({ t: "char", test: node.test, next })
    case "assert":
      return add({ t: "assert", kind: node.kind, next })
    case "seq":
      return node.items.reduceRight((after, item) => emit(item, after, states), next)
    case "alt":
      return node.options
        .map((option) => emit(option, next, states))
        .reduceRight((b, a) => add({ t: "split", a, b }))
    case "repeat": {
      let entry = next
      if (node.max === Infinity) {
        const loop = add({ t: "split", a: next, b: next })
        ;(states[loop] as { a: number }).a = emit(node.node, loop, states)
        entry = loop
      } else {
        for (let i = node.min; i < node.max; i++) {
          entry = add({ t: "split", a: emit(node.node, entry, states), b: next })
        }
      }
      for (let i = 0; i < node.min; i++) entry = emit(node.node, entry, states)
      return entry
    }
  }
}

function codePoints(text: string): number[] {
  return Array.from(text, (c) => c.codePointAt(0) as number)
}

/** Simulate every thread at once, starting a new one at each position. */
function run(states: readonly State[], start: number, text: readonly number[]): boolean {
  const seen = new Int32Array(states.length).fill(-1)
  let pending: number[] = []
  const word = (i: number) => i >= 0 && i < text.length && WORD(text[i] as number)
  for (let at = 0; at <= text.length; at++) {
    const stack = pending
    stack.push(start)
    const waiting: number[] = []
    while (stack.length > 0) {
      const id = stack.pop() as number
      if (seen[id] === at) continue
      seen[id] = at
      const state = states[id] as State
      if (state.t === "match") return true
      if (state.t === "char") waiting.push(id)
      else if (state.t === "split") stack.push(state.a, state.b)
      else if (
        state.kind === "start"
          ? at === 0
          : state.kind === "end"
            ? at === text.length
            : (word(at - 1) !== word(at)) === (state.kind === "boundary")
      ) {
        stack.push(state.next)
      }
    }
    pending = []
    if (at === text.length) break
    for (const id of waiting) {
      const state = states[id] as Extract<State, { t: "char" }>
      if (state.test(text[at] as number)) pending.push(state.next)
    }
  }
  return false
}
