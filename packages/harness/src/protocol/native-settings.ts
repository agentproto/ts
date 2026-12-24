/**
 * The native permission lines the daemon computes for a session (Claude Code's `permissions` block), carried to the
 * harness in `_meta.claudeCode.options.settings` of `session/new` and `session/load`. That channel is the `initialize`
 * message of the Claude Code process: neither an argument nor a file, so the agent cannot edit it.
 */

export interface NativeSettings {
  permissions: { ask?: string[]; deny?: string[]; allow?: string[] }
}

type Meta = Record<string, unknown>
const LISTS = ["ask", "deny", "allow"] as const

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const empty = (s: NativeSettings | undefined): boolean => s === undefined || LISTS.every(k => (s.permissions[k] ?? []).length === 0)

/**
 * `meta` with the lines added. No line: `meta` itself, untouched. A `settings` object already there: the operator's
 * keys and lines stay, ours are added without a duplicate. A `settings` that is a path, or `options` of another
 * shape: nothing is written (our lines never go through a path) and `applied` is false.
 */
export function withNativeSettings(meta: Meta | undefined, lines: NativeSettings | undefined): { meta: Meta | undefined; applied: boolean } {
  if (empty(lines)) return { meta, applied: true }
  const claudeCode = meta?.claudeCode
  if (claudeCode !== undefined && !isObject(claudeCode)) return { meta, applied: false }
  const options = claudeCode?.options
  if (options !== undefined && !isObject(options)) return { meta, applied: false }
  const existing = options?.settings
  if (existing !== undefined && !isObject(existing)) return { meta, applied: false }
  const permissions = existing?.permissions
  if (permissions !== undefined && !isObject(permissions)) return { meta, applied: false }
  const merged: Record<string, unknown> = { ...(permissions ?? {}) }
  for (const k of LISTS) {
    const theirs = merged[k]
    if (theirs !== undefined && !Array.isArray(theirs)) return { meta, applied: false }
    const list = [...((theirs as string[] | undefined) ?? [])]
    for (const line of lines!.permissions[k] ?? []) if (!list.includes(line)) list.push(line)
    if (list.length > 0) merged[k] = list
  }
  return {
    meta: { ...(meta ?? {}), claudeCode: { ...(claudeCode ?? {}), options: { ...(options ?? {}), settings: { ...(existing ?? {}), permissions: merged } } } },
    applied: true,
  }
}
