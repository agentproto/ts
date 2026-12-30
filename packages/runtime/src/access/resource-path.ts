/**
 * Resource paths of the access model: the one place that builds or splits them.
 *
 * Every id is ONE segment, percent-encoded with `encodeURIComponent` plus `*`
 * (the policy evaluator reads a trailing `*` as a wildcard). A given id has
 * exactly one valid spelling: `decodeResource` refuses any other.
 */

import { canonicalAppId } from "@agentproto/apps"

export type ResourceRef =
  | { kind: "host" }
  | { kind: "app"; app: string }
  | { kind: "app-data"; app: string; part: string }
  | { kind: "app-tool"; app: string; tool: string }
  | { kind: "agent"; agent: string }
  /** `path`: the file or subfolder below the folder, one id per segment. */
  | { kind: "folder"; folder: string; path?: readonly string[] }
  | { kind: "tool-server"; server: string }
  | { kind: "space"; space: string }
  | { kind: "space-agent"; space: string; agent: string }
  | { kind: "space-session"; space: string; session: string }
  | { kind: "space-data"; space: string; part: string }

const APP_ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
/** An id holding a percent escape would let a twice-encoded path pass for a once-encoded one. */
const ESCAPE_RE = /%[0-9A-Fa-f]{2}/
const MAX_PATH_LENGTH = 2048

function encodeId(id: string): string {
  if (id === "" || id === "." || id === ".." || ESCAPE_RE.test(id)) throw new Error("not a resource id")
  // Throws on a lone surrogate.
  return encodeURIComponent(id).replaceAll("*", "%2A")
}

function encodeApp(app: string): string {
  if (!APP_ID_RE.test(app)) throw new Error("not an app id")
  return `host/apps/${encodeId(app)}`
}

/** The path of a resource. Throws on an id that cannot be one. */
export function encodeResource(ref: ResourceRef): string {
  switch (ref.kind) {
    case "host":
      return "host"
    case "app":
      return encodeApp(ref.app)
    case "app-data":
      return `${encodeApp(ref.app)}/data/${encodeId(ref.part)}`
    case "app-tool":
      return `${encodeApp(ref.app)}/tools/${encodeId(ref.tool)}`
    case "agent":
      return `host/agents/${encodeId(ref.agent)}`
    case "folder":
      return ["host/folders", ref.folder, ...(ref.path ?? [])].map((s, i) => (i === 0 ? s : encodeId(s))).join("/")
    case "tool-server":
      return `host/tools/${encodeId(ref.server)}`
    case "space":
      return `space/${encodeId(ref.space)}`
    case "space-agent":
      return `space/${encodeId(ref.space)}/agents/${encodeId(ref.agent)}`
    case "space-session":
      return `space/${encodeId(ref.space)}/sessions/${encodeId(ref.session)}`
    case "space-data":
      return `space/${encodeId(ref.space)}/data/${encodeId(ref.part)}`
  }
}

function splitSpace(rest: readonly string[]): ResourceRef | undefined {
  const [space, kind, id] = rest.map((s, i) => (i === 1 ? s : decodeURIComponent(s)))
  if (space === undefined) return undefined
  if (rest.length === 1) return { kind: "space", space }
  if (rest.length !== 3) return undefined
  if (kind === "agents") return { kind: "space-agent", space, agent: id! }
  if (kind === "sessions") return { kind: "space-session", space, session: id! }
  if (kind === "data") return { kind: "space-data", space, part: id! }
  return undefined
}

function split(path: string): ResourceRef | undefined {
  const [root, ...rest] = path.split("/")
  if (root === "space") return splitSpace(rest)
  if (root !== "host") return undefined
  const [kind, id, sub, subId] = rest
  if (kind === undefined) return { kind: "host" }
  if (id === undefined) return undefined
  if (kind === "folders") {
    const path = rest.slice(2).map(s => decodeURIComponent(s))
    return { kind: "folder", folder: decodeURIComponent(id), ...(path.length ? { path } : {}) }
  }
  const first = decodeURIComponent(id)
  if (rest.length === 2) {
    if (kind === "apps") return { kind: "app", app: first }
    if (kind === "agents") return { kind: "agent", agent: first }
    if (kind === "tools") return { kind: "tool-server", server: first }
  }
  if (rest.length === 4 && kind === "apps") {
    if (sub === "data") return { kind: "app-data", app: first, part: decodeURIComponent(subId!) }
    if (sub === "tools") return { kind: "app-tool", app: first, tool: decodeURIComponent(subId!) }
  }
  return undefined
}

/** The resource a path names, or `undefined` when the path is not its one valid spelling. */
export function decodeResource(path: string): ResourceRef | undefined {
  if (typeof path !== "string" || path.length > MAX_PATH_LENGTH) return undefined
  try {
    const ref = split(path)
    return ref && encodeResource(ref) === path ? ref : undefined
  } catch {
    return undefined
  }
}

/**
 * The path with a renamed app read under its current id, so that the old and the
 * new id of one app are one resource. `undefined` for an invalid path.
 */
export function canonicalResource(path: string): string | undefined {
  const ref = decodeResource(path)
  if (!ref) return undefined
  return "app" in ref ? encodeResource({ ...ref, app: canonicalAppId(ref.app) }) : path
}
