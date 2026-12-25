/** Where a resumed conversation (`resumeSessionId`) works when the caller names no `cwd`. */
import { statSync } from "node:fs"
import type { SessionDescriptor, SessionsRegistry } from "../../sessions/sessions.js"

/** The most recent session of `adapter` that holds the adapter-native
 *  conversation `id`. Older rows leave the hot list and finished ones can be
 *  archived: neither changes who owns the conversation. */
export function conversationOwner(
  registry: Pick<SessionsRegistry, "list">,
  id: string,
  adapter: string,
): SessionDescriptor | undefined {
  return registry
    .list({ includeCold: true, includeArchived: true })
    .filter(d => d.adapterSessionId === id && d.adapterSlug === adapter)
    .sort((x, y) => (x.startedAt ?? "").localeCompare(y.startedAt ?? ""))
    .at(-1)
}

/** Whether session `row` has a conversation that `adapter` can resume. */
export function isResumableRow(
  row: SessionDescriptor,
  adapter: string,
): row is SessionDescriptor & { adapterSessionId: string } {
  return !!row.adapterSessionId && row.adapterSlug === adapter
}

function isAvailableFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    // Gone (ENOENT, ENOTDIR) or out of reach (EACCES): no session can start there.
    return false
  }
}

/**
 * The folder of the session `id` resumes: a session id of this daemon, or an
 * adapter conversation id one of its sessions holds. `undefined` when no
 * session matches, when the session named has no conversation `adapter` can
 * resume (the resume is dropped then), or when it ran in a sandbox (its `cwd`
 * is a path inside the box). `missing` when that folder is gone or unreadable.
 */
export function resumedSessionCwd(
  registry: Pick<SessionsRegistry, "get" | "list">,
  id: string,
  adapter: string,
): { cwd: string; sessionId: string; missing: boolean } | undefined {
  const source = registry.get(id) ?? conversationOwner(registry, id, adapter)
  if (!source?.cwd || source.remote || !isResumableRow(source, adapter)) return undefined
  return { cwd: source.cwd, sessionId: source.id, missing: !isAvailableFolder(source.cwd) }
}
