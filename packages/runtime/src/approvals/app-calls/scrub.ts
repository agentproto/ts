/**
 * Keeps a call token out of anything a tool hands back (output, error text): a driver that prints its
 * environment must not write it to a transcript.
 *
 * What is examined: strings (and object keys), arrays, Maps, Sets, byte buffers (read as text), errors with
 * everything they carry (`message`, `stack`, `cause`, `stderr`, `stdout`, any own property, the members of an
 * `AggregateError`) and every other object by ALL its own properties, enumerable or not, string or symbol keyed.
 * The walk is iterative (no depth limit to fall off) and follows a cycle once.
 *
 * What is not: an accessor property is never run (it may throw, or do anything), so it is left out of a rebuilt
 * copy; a Date, a RegExp, a Promise and a function hold no text the walk can read and come back as they are.
 * A value that holds no token comes back as the same object; one that does is rebuilt with the token masked,
 * and the original is never changed.
 */

import { APP_CALL_TOKEN_IN_TEXT } from "./tokens.js"

const MASK = "[app-call-token]"

interface Walk {
  hits: number
  seen: Map<object, unknown>
  todo: Array<() => void>
}

function maskText(text: string, w: Walk): string {
  return text.replace(APP_CALL_TOKEN_IN_TEXT, () => { w.hits++; return MASK })
}

/** Own properties by descriptor, enumerable or not, string or symbol keyed. Accessors are not run and not copied. */
function copyProps(from: object, to: object, w: Walk, skip: readonly string[]): void {
  for (const key of Reflect.ownKeys(from)) {
    if (typeof key === "string" && skip.includes(key)) continue
    const d = Object.getOwnPropertyDescriptor(from, key)
    if (d === undefined || !("value" in d)) continue
    try {
      Object.defineProperty(to, typeof key === "string" ? maskText(key, w) : key, { ...d, value: copy(d.value, w) })
    } catch { /* a property the copy cannot hold is left out, never an error for the call */ }
  }
}

function copy(value: unknown, w: Walk): unknown {
  if (typeof value === "string") return maskText(value, w)
  if (value === null || typeof value !== "object") return value
  const known = w.seen.get(value)
  if (known !== undefined) return known

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length)
    w.seen.set(value, out)
    // By descriptor like an object: indices and extra keys, an accessor never run, the length kept.
    w.todo.push(() => copyProps(value, out, w, ["length"]))
    return out
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>()
    w.seen.set(value, out)
    w.todo.push(() => { for (const [k, v] of value) out.set(copy(k, w), copy(v, w)) })
    return out
  }
  if (value instanceof Set) {
    const out = new Set<unknown>()
    w.seen.set(value, out)
    w.todo.push(() => { for (const v of value) out.add(copy(v, w)) })
    return out
  }
  if (ArrayBuffer.isView(value)) {
    // Bytes: masked when they spell a token, left exactly as they are otherwise.
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    const before = w.hits
    const text = maskText(bytes.toString("latin1"), w)
    if (w.hits === before) return value
    const out = Buffer.from(text, "latin1")
    w.seen.set(value, out)
    return out
  }
  if (value instanceof Error) {
    const message = Object.getOwnPropertyDescriptor(value, "message")
    const out = new Error(maskText(message !== undefined && typeof message.value === "string" ? message.value : "", w))
    Object.setPrototypeOf(out, Object.getPrototypeOf(value))
    w.seen.set(value, out)
    w.todo.push(() => {
      copyProps(value, out, w, ["message"])
    })
    return out
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof Promise) return value

  const out = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>
  w.seen.set(value, out)
  w.todo.push(() => copyProps(value, out, w, []))
  // A class instance keeps its prototype; a plain object stays plain.
  return out
}

/** `{ value, hits }`: the value with every token masked, and how many were found. */
function walk<T>(value: T): { value: T; hits: number } {
  const w: Walk = { hits: 0, seen: new Map(), todo: [] }
  const root = copy(value, w)
  for (let task = w.todo.pop(); task !== undefined; task = w.todo.pop()) task()
  return { value: root as T, hits: w.hits }
}

/** The value with every call token masked. A value that holds none is returned as it is, the same object. */
export function scrubCallTokens<T>(value: T): T {
  const r = walk(value)
  return r.hits === 0 ? value : r.value
}

/** The same error with the token masked out of everything it carries; the error itself when it holds none. */
export function scrubCallTokenError(err: unknown): unknown {
  return scrubCallTokens(err)
}
