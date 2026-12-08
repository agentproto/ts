/**
 * Records every `fs` / `fs.promises` call whose path argument falls under a
 * watched directory. Patches the live module objects (the ESM namespaces of
 * `node:fs` / `node:fs/promises` are re-synced), so it sees calls made through
 * `import { readFile } from "node:fs/promises"` as well as `fs.readFileSync`.
 *
 * Limit: native code that opens files itself (a child process, sqlite) is not
 * seen; the test also scans the watched tree for what was created.
 */

import fs from "node:fs"
import { realpathSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"

export interface FsTouch {
  op: string
  path: string
  /** "read" = looks, "write" = creates, changes or removes. */
  kind: "read" | "write"
}

const READ_OP = /^(?:fs|fsp)\.(?:read|stat|lstat|exists|access|realpath|opendir|readlink|createReadStream|statfs|watch)/

export interface FsTrace {
  touches: FsTouch[]
  stop(): void
}

export function traceFs(watched: readonly string[]): FsTrace {
  const roots = new Set<string>()
  for (const w of watched) {
    roots.add(w)
    try {
      roots.add(realpathSync(w))
    } catch {
      /* not created yet: the plain path is enough */
    }
  }
  const touches: FsTouch[] = []
  const under = (s: string): boolean => [...roots].some((r) => s === r || s.startsWith(`${r}/`))
  const record = (op: string, args: unknown[]): void => {
    for (const a of args) {
      const s = typeof a === "string" ? a : a instanceof URL ? a.pathname : Buffer.isBuffer(a) ? a.toString() : undefined
      if (s && under(s)) {
        touches.push({ op, path: s, kind: READ_OP.test(op) ? "read" : "write" })
        return
      }
    }
  }
  const restore: Array<() => void> = []
  const wrap = (obj: Record<string, unknown>, label: string): void => {
    for (const k of Object.keys(obj)) {
      const f = obj[k]
      if (typeof f !== "function" || /^[A-Z]/.test(k) || k === "promises") continue
      const desc = Object.getOwnPropertyDescriptor(obj, k)
      if (!desc || !desc.configurable) continue
      const wrapped = function (this: unknown, ...a: unknown[]) {
        record(`${label}.${k}`, a)
        return (f as (...x: unknown[]) => unknown).apply(this, a)
      }
      Object.defineProperty(obj, k, { ...desc, value: wrapped })
      restore.push(() => Object.defineProperty(obj, k, desc))
    }
  }
  wrap(fs as unknown as Record<string, unknown>, "fs")
  wrap(fs.promises as unknown as Record<string, unknown>, "fsp")
  syncBuiltinESMExports()
  return {
    touches,
    stop() {
      for (const r of restore.reverse()) r()
      syncBuiltinESMExports()
    },
  }
}
