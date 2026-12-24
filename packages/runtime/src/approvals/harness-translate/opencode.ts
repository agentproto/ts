/**
 * The form OpenCode gives its permission rules, from trials on the pinned version (2.6.7), not from its documentation:
 *  - `permission.<key>: "ask"` makes the tool ask; the keys `shell`, `write`, `edit`, `webfetch`, `read`, `glob`, `grep` and `websearch` each did, and `"*"` asks about every tool.
 *  - A pattern under `shell` matched a command inside `a && b`, `a; b` and `$(b)`, but NOT the same command behind a wrapper
 *    (`timeout 5 b`): the daemon reads through wrappers, so a pattern line would leave a rule unasked. No pattern line is written: a rule on a
 *    command, an address or a path asks its whole tool, and the daemon decides what it is asked.
 * Only these names are written. Any other tool name is not verified: the caller asks every tool and says so.
 */

import type { Rendered } from "./claude-code.js"

/** The permission keys verified to ask on OpenCode 2.6.7; the tool docs list them from here. */
export const OPENCODE_VERIFIED_KEYS: readonly string[] = ["shell", "write", "edit", "webfetch", "read", "glob", "grep", "websearch"]
const VERIFIED_KEYS = new Set(OPENCODE_VERIFIED_KEYS)

/** Every tool, as an `ask`. */
export const OPENCODE_ASK_EVERY_TOOL: Rendered = { tool: "*", text: "*" }

/** A verified tool name as an `ask`. Undefined: a prefix, a pattern, or a name not verified (the caller asks every tool). */
export function renderOpencodeAsk(kind: "exact" | "prefix", name: string, glob?: string): Rendered | undefined {
  if (kind !== "exact" || glob !== undefined || !VERIFIED_KEYS.has(name)) return undefined
  return { tool: name, text: name }
}
