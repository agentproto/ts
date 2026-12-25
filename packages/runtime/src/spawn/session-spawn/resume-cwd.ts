/** Where a resumed conversation (`resumeSessionId`) works when the caller names no `cwd`. */
import { statSync } from "node:fs"
import type { SessionDescriptor, SessionsRegistry } from "../../sessions/sessions.js"

/** The most recent session of `adapter` that holds the adapter-native conversation `id`. */
export function conversationOwner(
  registry: Pick<SessionsRegistry, "list">,
  id: string,
  adapter: string,
): SessionDescriptor | undefined {
  return registry
    .list()
    .filter(d => d.adapterSessionId === id && d.adapterSlug === adapter)
    .sort((x, y) => (x.startedAt ?? "").localeCompare(y.startedAt ?? ""))
    .at(-1)
}

/**
 * The folder of the session `id` resumes: a session id of this daemon, or an
 * adapter conversation id one of its sessions holds. `undefined` when no
 * session matches, or when the match ran in a sandbox (its `cwd` is a path
 * inside the box). `missing` when that folder is no longer there.
 */
export function resumedSessionCwd(
  registry: Pick<SessionsRegistry, "get" | "list">,
  id: string,
  adapter: string,
): { cwd: string; sessionId: string; missing: boolean } | undefined {
  const source = registry.get(id) ?? conversationOwner(registry, id, adapter)
  if (!source?.cwd || source.remote) return undefined
  const missing = !statSync(source.cwd, { throwIfNoEntry: false })?.isDirectory()
  return { cwd: source.cwd, sessionId: source.id, missing }
}
