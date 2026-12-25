/**
 * The Claude Code settings files an app's session reads: its own isolated folder (`user`) and the project's shared
 * settings (`project`), not the project's `settings.local.json`. Those are one person's, and from a linked worktree
 * Claude Code takes them from the main checkout, which an app's session cannot read: it would then refuse to start.
 */
export const APP_SETTING_SOURCES: readonly string[] = ["user", "project"]

type Meta = Record<string, unknown>
const isObject = (v: unknown): v is Meta => typeof v === "object" && v !== null && !Array.isArray(v)

/** `_meta` of `session/new` and `session/load` with the sources limited to those. Everything else, and a shorter list already there, stays. */
export function withAppSettingSources(meta: Meta | undefined): Meta {
  const claudeCode = isObject(meta?.claudeCode) ? meta.claudeCode : {}
  const options = isObject(claudeCode.options) ? claudeCode.options : {}
  const asked = Array.isArray(options.settingSources) ? options.settingSources : APP_SETTING_SOURCES
  const settingSources = APP_SETTING_SOURCES.filter(source => asked.includes(source))
  return { ...meta, claudeCode: { ...claudeCode, options: { ...options, settingSources } } }
}
