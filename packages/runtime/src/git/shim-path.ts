/**
 * Where the PATH shims live and how their directory gets on a PATH. A leaf
 * module (`provenance-shim.ts` re-exports it): the lean entries that only use
 * shims already on disk must not load the code that renders them.
 */
import { delimiter, join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"

/**
 * Prepend `shimDir` to `basePath` so the shim's `gh` shadows the real one.
 * Deduplicates a `shimDir` that already leads `basePath` (idempotent across a
 * re-spawn that inherited an already-shimmed PATH), and tolerates an empty
 * base. Pure: the PATH-assembly half the tests pin directly.
 */
export function assembleShimPath(
  shimDir: string,
  basePath: string,
  sep: string = delimiter,
): string {
  const base = basePath ?? ""
  const entries = base.length > 0 ? base.split(sep) : []
  if (entries[0] === shimDir) return base
  return [shimDir, ...entries].join(sep)
}

/** Where the shim directory lives by default: a sibling of the other
 *  `~/.agentproto/` runtime dirs. */
export function defaultGhShimBaseDir(): string {
  return join(agentprotoHome(), "shims")
}
