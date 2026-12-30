/**
 * Resource paths of the access model: the one place that builds or splits them.
 *
 * Every id is ONE segment, percent-encoded with `encodeURIComponent` plus `*`
 * (the policy evaluator reads a trailing `*` as a wildcard). A given id has
 * exactly one valid spelling: `decodeResource` refuses any other.
 *
 * Below a folder, a segment is one name: it holds no separator. The paths are
 * compared as written, so the caller must give the real on-disk names (their
 * case and Unicode form), or a deny on a name does not cover another spelling.
 */

import { appIdAliases } from "@agentproto/apps"

export type ResourceRef =
  | { kind: "host" }
  | { kind: "app"; app: string }
  | { kind: "app-data"; app: string; part: string }
  | { kind: "app-tool"; app: string; tool: string }
  | { kind: "agent"; agent: string }
  /** `path`: the file or subfolder below the folder, one name per segment. */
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

/** A name below a folder: a separator in it would hide it from a deny on its parent. */
function encodeName(name: string): string {
  if (/[/\\\0]/.test(name)) throw new Error("not a file name")
  return encodeId(name)
}

function encodeApp(app: string): string {
  if (!APP_ID_RE.test(app)) throw new Error("not an app id")
  return `host/apps/${encodeId(app)}`
}

/** The path of a resource. Throws on an id that cannot be one, or on a path too long to be read back. */
export function encodeResource(ref: ResourceRef): string {
  const path = write(ref)
  if (path.length > MAX_PATH_LENGTH) throw new Error("resource path too long")
  return path
}

function write(ref: ResourceRef): string {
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
      return ["host/folders", encodeId(ref.folder), ...(ref.path ?? []).map(encodeName)].join("/")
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
 * `path` under every id of its app (a renamed app has two, and both can be
 * installed), itself first. `undefined` for an invalid path.
 */
export function resourceAliases(path: string): string[] | undefined {
  const ref = decodeResource(path)
  if (!ref) return undefined
  if (!("app" in ref)) return [path]
  const names = new Set([path])
  for (const app of appIdAliases(ref.app)) {
    try {
      names.add(encodeResource({ ...ref, app }))
    } catch {
      // Too long under this id: no request can name it.
    }
  }
  return [...names]
}
