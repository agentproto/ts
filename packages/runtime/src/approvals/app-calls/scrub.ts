/**
 * Keeps a call token out of anything a tool hands back (output, error text): a driver that prints its
 * environment must not write it to a transcript.
 *
 * Every part of the value is examined, however deep: the walk is iterative (no depth limit to fall off), it
 * follows a cycle once, and it reaches what an error carries beyond its message (`cause`, `stderr`, `stdout`,
 * any own property, the members of an `AggregateError`). A value that holds no token comes back as it was; one
 * that does is rebuilt with the token masked, so the original is never changed.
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

function copy(value: unknown, w: Walk): unknown {
  if (typeof value === "string") return maskText(value, w)
  if (value === null || typeof value !== "object") return value
  const known = w.seen.get(value)
  if (known !== undefined) return known

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length)
    w.seen.set(value, out)
    w.todo.push(() => { for (let i = 0; i < value.length; i++) out[i] = copy(value[i], w) })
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
    const out = new Error(maskText(value.message, w))
    Object.setPrototypeOf(out, Object.getPrototypeOf(value))
    w.seen.set(value, out)
    w.todo.push(() => {
      for (const name of Object.getOwnPropertyNames(value)) {
        if (name === "message") continue
        const d = Object.getOwnPropertyDescriptor(value, name)
        if (d === undefined) continue
        if ("value" in d) Object.defineProperty(out, name, { ...d, value: name === "stack" ? maskText(String(d.value), w) : copy(d.value, w) })
        else Object.defineProperty(out, name, d)
      }
    })
    return out
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof Promise) return value

  const out = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>
  w.seen.set(value, out)
  w.todo.push(() => {
    for (const [k, v] of Object.entries(value)) out[maskText(k, w)] = copy(v, w)
  })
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
