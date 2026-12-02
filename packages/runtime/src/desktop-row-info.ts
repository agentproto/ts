/**
 * What a Claude Desktop conversation row (`cc:<uuid>`) means to a human:
 * its title, cwd, repository, last activity and a snippet of its last
 * message, read from the app's own local store and transcript; plus the
 * `title:<text>` address `message_send` accepts, resolved without guessing.
 *
 * An external row alone is an anonymous uuid. Without this, a caller picks
 * the wrong chat and sends a topic to a conversation that is not about it.
 */

import { existsSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import {
  listDesktopConversations,
  readDesktopConversation,
  type DesktopConversation,
  type DesktopListOptions,
} from "./desktop-conversations.js"

/** Prefix of the title address: `message_send {to:"title:<text>"}`. */
export const TITLE_ADDRESS_PREFIX = "title:"

const EXCERPT_CHARS = 280
/** Transcripts read per list call (newest first): a transcript read is a file parse. */
const MAX_EXCERPTS = 30

export interface DesktopRowInfo {
  /** The title Claude Desktop shows for the conversation. */
  title: string
  cwd?: string
  /** Name of the git repository the cwd belongs to (a worktree resolves to its main repo). */
  repo?: string
  lastActivityAt?: string
  /** First characters of the conversation's last user/assistant message. */
  lastMessage?: { role: string; text: string }
}

/** Repository name of `cwd`: the folder holding `.git`, following a worktree's gitdir to its main repo. */
export function repoNameOf(cwd: string): string | undefined {
  let dir = resolve(cwd)
  for (let i = 0; i < 40; i++) {
    const dotGit = join(dir, ".git")
    if (existsSync(dotGit)) {
      try {
        if (statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))
          if (m) {
            // <main>/.git/worktrees/<name> -> <main>
            const gitdir = resolve(dir, m[1]!.trim())
            const marker = `${join(".git", "worktrees")}`
            const at = gitdir.indexOf(marker)
            if (at > 0) return basename(gitdir.slice(0, at - 1))
          }
        }
      } catch {
        /* fall through to the folder name */
      }
      return basename(dir)
    }
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  return undefined
}

const clip = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > EXCERPT_CHARS ? `${t.slice(0, EXCERPT_CHARS - 1)}…` : t
}

/** Rows of the Desktop store keyed by `cc:<id>`. Unreadable store → empty. */
async function desktopByExternalId(opts: DesktopListOptions): Promise<Map<string, DesktopConversation>> {
  try {
    const all = await listDesktopConversations({ ...opts, app: "claude", includeArchived: true, limit: 500 })
    return new Map(all.map(c => [c.externalId, c]))
  } catch {
    return new Map()
  }
}

/**
 * Info for each `cc:<id>` row id, in the order given. The snippet is read for
 * the first {@link MAX_EXCERPTS} only (callers pass rows newest first).
 */
export async function describeDesktopRows(
  externalIds: readonly string[],
  opts: DesktopListOptions = {},
): Promise<Map<string, DesktopRowInfo>> {
  const store = await desktopByExternalId(opts)
  const out = new Map<string, DesktopRowInfo>()
  let excerpts = 0
  for (const id of externalIds) {
    const c = store.get(id)
    if (!c) continue
    const repo = c.cwd ? repoNameOf(c.cwd) : undefined
    const info: DesktopRowInfo = {
      title: c.title,
      ...(c.cwd ? { cwd: c.cwd } : {}),
      ...(repo ? { repo } : {}),
      ...(c.lastActivityMs !== undefined ? { lastActivityAt: new Date(c.lastActivityMs).toISOString() } : {}),
    }
    if (c.cwd && excerpts < MAX_EXCERPTS) {
      excerpts++
      try {
        const r = await readDesktopConversation({ app: "claude", id: c.id, tail: 8, conversation: c, ...opts })
        const last = [...r.messages].reverse().find(m => (m.role === "user" || m.role === "assistant") && m.text?.trim())
        if (last?.text) info.lastMessage = { role: last.role, text: clip(last.text) }
      } catch {
        /* no transcript yet: the row is still described */
      }
    }
    out.set(id, info)
  }
  return out
}

export type TitleResolution =
  | { ok: true; externalId: string; title: string }
  | { ok: false; error: "no_such_conversation" | "ambiguous_title" | "not_registered"; message: string; candidates?: DesktopRowInfo[] }

const norm = (s: string): string => s.normalize().toLowerCase().replace(/\s+/g, " ").trim()

/**
 * `title:<text>` -> the one `cc:<id>`. An exact (case-insensitive) title wins;
 * otherwise a substring that matches exactly one conversation. Several
 * matches are an error listing them, never a pick. The chat must have
 * registered with the daemon (`isRegistered`), or nothing could receive it.
 */
export async function resolveDesktopTitle(
  address: string,
  isRegistered: (externalId: string) => boolean,
  opts: DesktopListOptions = {},
): Promise<TitleResolution> {
  const wanted = norm(address.slice(TITLE_ADDRESS_PREFIX.length))
  if (!wanted) {
    return { ok: false, error: "no_such_conversation", message: `"${address}" names no title` }
  }
  const all = await listDesktopConversations({ ...opts, app: "claude", limit: 500 })
  const exact = all.filter(c => norm(c.title) === wanted)
  const hits = exact.length > 0 ? exact : all.filter(c => norm(c.title).includes(wanted))
  if (hits.length === 0) {
    return { ok: false, error: "no_such_conversation", message: `no Claude Desktop conversation has a title matching "${wanted}"` }
  }
  if (hits.length > 1) {
    return {
      ok: false,
      error: "ambiguous_title",
      message:
        `${hits.length} Claude Desktop conversations match "${wanted}": address one by its exact cc:<id> (or a longer title). ` +
        hits
          .slice(0, 10)
          .map(c => `${c.externalId} "${c.title}"${c.cwd ? ` (${c.cwd})` : ""}`)
          .join("; "),
      candidates: hits.slice(0, 10).map(c => ({
        title: c.title,
        ...(c.cwd ? { cwd: c.cwd } : {}),
        ...(c.lastActivityMs !== undefined ? { lastActivityAt: new Date(c.lastActivityMs).toISOString() } : {}),
      })),
    }
  }
  const hit = hits[0]!
  if (!isRegistered(hit.externalId)) {
    return {
      ok: false,
      error: "not_registered",
      message: `"${hit.title}" (${hit.externalId}) has not registered with the daemon yet: it has made no MCP call or hook; use desktop_conversation_ask to reach it`,
    }
  }
  return { ok: true, externalId: hit.externalId, title: hit.title }
}
