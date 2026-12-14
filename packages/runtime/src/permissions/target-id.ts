/**
 * Target identifiers: one grammar for everything a permission or an approval
 * can be about.
 *
 *   agentproto/<name>                a native tool
 *   app:<appId>/<toolId>             an app-bundled tool
 *   action:<id>                      a declared action
 *   policy:<name>                    every tool whose approval class references
 *                                    that policy (`approval: "policy:<name>"`)
 *   <alias>/<tool>                   an imported MCP tool
 *   harness:<harness>/<tool>         a harness tool call
 *   workflow:<workflowId>/<stepId>   a workflow step
 *
 * A prefixed space is `<space>:<id>`; a native tool and an imported tool carry
 * no prefix of their own (an imported id is the bare `<alias>/<tool>`). Prefix
 * matching (`app:crm/*`) is the same in every space: a trailing `*` matches
 * whatever follows, and an exact id wins over a prefix.
 *
 * `harness:` and `workflow:` parse and match but no call site produces them
 * yet. `targetOfKind` maps the older approval kinds to their target id, so a
 * record written before the `target` field existed still resolves one.
 */

export type TargetSpace = "native" | "app" | "action" | "policy" | "imported" | "harness" | "workflow"

export interface ParsedTargetId {
  /** The canonical target id, exactly as written. */
  target: string
  space: TargetSpace
  /** The id without its space prefix: `agentproto/file_write`, `crm/send_mail`,
   *  `mail:send`, `mail/send`, `claude-code/Bash`, `review/publish`. */
  id: string
  /** For a scoped space (`app`, `harness`, `workflow`, `imported`), the
   *  segment before the last `/`; an appId may itself contain one
   *  (`@scope/name`). */
  scope?: string
  /** The segment after the last `/` in a scoped space. */
  name?: string
}

const PREFIXED: Readonly<Record<string, TargetSpace>> = {
  app: "app",
  action: "action",
  policy: "policy",
  harness: "harness",
  workflow: "workflow",
}

const NATIVE_PREFIX = "agentproto/"

/**
 * Parse a target id, or `undefined` when it is malformed.
 *
 * The space is decided by the leading `<space>:` (only `app`, `action`,
 * `policy`, `harness` and `workflow` are prefixed) or, with no colon, by the
 * native
 * `agentproto/` prefix or the bare imported `<alias>/<tool>` shape. A colon
 * naming an unknown space is refused. App, harness, workflow and imported
 * ids keep everything before the last `/` as their scope, so an appId such as
 * `@scope/name` still splits at the tool segment.
 */
export function parseTargetId(value: string): ParsedTargetId | undefined {
  if (value === "" || /\s/.test(value)) return undefined
  const colon = value.indexOf(":")
  if (colon > 0) {
    const space = PREFIXED[value.slice(0, colon)]
    if (space === undefined) return undefined
    const id = value.slice(colon + 1)
    if (id === "") return undefined
    if (space === "action" || space === "policy") return { target: value, space, id }
    const slash = id.lastIndexOf("/")
    if (slash <= 0 || slash === id.length - 1) return undefined
    return { target: value, space, id, scope: id.slice(0, slash), name: id.slice(slash + 1) }
  }
  // No recognised prefix: `agentproto/<name>` or `<alias>/<tool>`. A colon
  // anywhere means an unknown prefixed space, not an imported id.
  if (value.includes(":")) return undefined
  const slash = value.lastIndexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  if (value.startsWith(NATIVE_PREFIX)) {
    return { target: value, space: "native", id: value, scope: "agentproto", name: value.slice(NATIVE_PREFIX.length) }
  }
  return { target: value, space: "imported", id: value, scope: value.slice(0, slash), name: value.slice(slash + 1) }
}

/** True when `value` is a well-formed target id (see {@link parseTargetId}). */
export function isTargetId(value: string): boolean {
  return parseTargetId(value) !== undefined
}

/**
 * True when `target` is `pattern`, or when `pattern` ends in `*` and `target`
 * starts with the part before it. The exact comparison is the caller's
 * precedence rule where both a declaration and a prefix could match.
 */
export function targetMatches(pattern: string, target: string): boolean {
  if (pattern === target) return true
  if (!pattern.endsWith("*")) return false
  return target.startsWith(pattern.slice(0, -1))
}

/** The canonical target id of a native tool. */
export function nativeTarget(name: string): string {
  return `${NATIVE_PREFIX}${name}`
}

/** The canonical target id of an app-bundled tool. */
export function appTarget(appId: string, toolId: string): string {
  return `app:${appId}/${toolId}`
}

/** The canonical target id of a declared action. */
export function actionTarget(action: string): string {
  return `action:${action}`
}

/** The canonical target id of a named tool approval policy. */
export function policyTarget(name: string): string {
  return `policy:${name}`
}

/** The canonical target id of an imported MCP tool (the bare `<alias>/<tool>`). */
export function importedTarget(alias: string, tool: string): string {
  return `${alias}/${tool}`
}

/** The canonical target id of a harness tool call. */
export function harnessTarget(harness: string, tool: string): string {
  return `harness:${harness}/${tool}`
}

/** The canonical target id of a workflow step. */
export function workflowTarget(workflowId: string, stepId: string): string {
  return `workflow:${workflowId}/${stepId}`
}

const APP_TOOL_KIND_PREFIX = "app-tool:"
const IMPORTED_TOOL_KIND_PREFIX = "imported-tool:"
const HARNESS_TOOL_KIND_PREFIX = "harness-tool:"

/**
 * The target id an older approval `kind` names, or `undefined` when the kind
 * is not a tool target (a free-form action class such as `send`, a device
 * pairing, a test card). App and harness kinds gain their space prefix;
 * an imported kind drops its own and keeps the bare `<alias>/<tool>`.
 *
 * A record written with the optional `target` field uses that field, which is
 * canonical; this only covers records that predate it.
 */
export function targetOfKind(kind: string): string | undefined {
  if (kind.startsWith(APP_TOOL_KIND_PREFIX)) {
    const rest = kind.slice(APP_TOOL_KIND_PREFIX.length)
    return rest === "" ? undefined : `app:${rest}`
  }
  if (kind.startsWith(IMPORTED_TOOL_KIND_PREFIX)) {
    const rest = kind.slice(IMPORTED_TOOL_KIND_PREFIX.length)
    return rest === "" ? undefined : rest
  }
  if (kind.startsWith(HARNESS_TOOL_KIND_PREFIX)) {
    const rest = kind.slice(HARNESS_TOOL_KIND_PREFIX.length)
    return rest === "" ? undefined : `harness:${rest}`
  }
  return undefined
}
