/**
 * opencode native transcript store, split out of transcript-export.ts to
 * keep that file under its freeze cap. Re-exported from there, so the
 * dynamic imports in conversations/conversation-store.ts are unchanged.
 *
 * Native store: ${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db — a
 * SQLite store keyed by the ACP session id. OpenCode 2 writes to
 * session_v2/session_message/session_part. Its migration retains the old
 * tables, so look up the version of each session rather than treating those
 * legacy rows as the current history.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ConversationCandidate } from "../conversations/conversation-store.js"
import type { ExportedMessage, ExportedSession, ExportedSessionMeta } from "./transcript-export.js"
import { openReadonlySqlite, withRetryOnBusy, type SqliteDb } from "./sqlite-read.js"

interface OpenCodeSessionRow {
  id: string
  directory?: string
  title?: string
  model?: string
  cost?: number
  tokens_input?: number
  tokens_output?: number
  tokens_reasoning?: number
  tokens_cache_read?: number
  tokens_cache_write?: number
  time_created?: number
  time_updated?: number
}
interface OpenCodeMessageRow {
  id: string
  data: string
  time_created: number
  type?: "user" | "assistant"
}
interface OpenCodePartRow {
  message_id: string
  data: string
  type?: string
}

function openCodeSessionTables(db: SqliteDb): Array<"session_v2" | "session"> {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session') ORDER BY name DESC",
  ).all() as Array<{ name: "session_v2" | "session" }>
  return rows.map(({ name }) => name)
}

/** The session's isolated opencode data dir (`credentialDataHome`) when it
 *  exists, else the operator's global one. */
function openCodeDbPath(configDir?: string): string {
  if (configDir) {
    const isolated = join(configDir, "auth-data", "opencode", "opencode.db")
    if (existsSync(isolated)) return isolated
  }
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  return join(dataHome, "opencode", "opencode.db")
}

/** `{"id":"gpt-5-mini","providerID":"openai",…}` → `openai/gpt-5-mini`. */
function openCodeModelLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const m = JSON.parse(raw) as { id?: string; modelID?: string; providerID?: string }
    const id = m.modelID ?? m.id
    if (!id) return undefined
    return m.providerID ? `${m.providerID}/${id}` : id
  } catch {
    return undefined
  }
}

export async function exportOpenCodeSession(
  conversationId: string,
  configDir?: string,
): Promise<ExportedSession> {
  const dbPath = openCodeDbPath(configDir)
  const db = await openReadonlySqlite(dbPath, "opencode")
  try {
    let session: OpenCodeSessionRow | undefined
    let v2 = false
    for (const table of openCodeSessionTables(db)) {
      session = withRetryOnBusy(
        () => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(conversationId) as unknown as OpenCodeSessionRow | undefined,
      )
      if (session) {
        v2 = table === "session_v2"
        break
      }
    }
    if (!session) {
      throw new Error(
        `opencode: session "${conversationId}" not found in ${dbPath}. ` +
          `Sessions are keyed by the ACP session id (ses_…) recorded as adapterSessionId.`,
      )
    }
    const messageSql = v2
      ? "SELECT id, data, time_created, type FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq"
      : "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id"
    const partSql = v2
      ? "SELECT message_id, data, type FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal"
      : "SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created, id"
    const msgRows = withRetryOnBusy(() => db.prepare(messageSql).all(conversationId) as unknown as OpenCodeMessageRow[])
    const partRows = withRetryOnBusy(() => db.prepare(partSql).all(conversationId) as unknown as OpenCodePartRow[])

    const partsByMsg = new Map<string, OpenCodePartRow[]>()
    for (const r of partRows) {
      const list = partsByMsg.get(r.message_id) ?? []
      list.push(r)
      partsByMsg.set(r.message_id, list)
    }

    const messages: ExportedMessage[] = []
    let toolCallCount = 0
    for (const m of msgRows) {
      let mdata: { role?: string; text?: string }
      try {
        mdata = JSON.parse(m.data) as typeof mdata
      } catch {
        continue
      }
      const role: ExportedMessage["role"] = (m.type ?? mdata.role) === "assistant" ? "assistant" : "user"
      let text = v2 && role === "user" ? mdata.text ?? "" : ""
      let reasoning = ""
      const toolCalls: { name: string; args: string }[] = []
      const toolResults: { name?: string; text: string }[] = []
      for (const pr of partsByMsg.get(m.id) ?? []) {
        let part: {
          type?: string
          text?: string
          tool?: string
          name?: string
          state?: {
            input?: unknown
            output?: unknown
            content?: Array<{ type: string; text?: string }>
          }
        }
        try {
          part = JSON.parse(pr.data) as typeof part
        } catch {
          continue
        }
        switch (pr.type ?? part.type) {
          case "text":
            if (part.text) text += part.text
            break
          case "reasoning":
            if (part.text) reasoning += part.text
            break
          case "tool": {
            const name = part.name ?? part.tool ?? "tool"
            toolCalls.push({ name, args: JSON.stringify(part.state?.input ?? {}) })
            toolCallCount += 1
            const content = part.state?.content
            const output = v2
              ? Array.isArray(content)
                ? content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n")
                : undefined
              : part.state?.output
            if (output !== undefined && output !== null && output !== "") {
              toolResults.push({ name, text: typeof output === "string" ? output : JSON.stringify(output) })
            }
            break
          }
          // step-start / step-finish / patch / snapshot / file — skip.
        }
      }
      if (text.trim() || reasoning.trim() || toolCalls.length) {
        const em: ExportedMessage = { role }
        if (text.trim()) em.text = text.trim()
        if (reasoning.trim()) em.reasoning = reasoning.trim()
        if (toolCalls.length) em.toolCalls = toolCalls
        em.ts = m.time_created
        messages.push(em)
      }
      for (const tr of toolResults) {
        messages.push({ role: "tool", text: tr.text, ...(tr.name ? { toolName: tr.name } : {}) })
      }
    }

    const meta: ExportedSessionMeta = { source: "opencode" }
    if (session.title) meta.title = session.title
    const model = openCodeModelLabel(session.model)
    if (model) meta.model = model
    if (session.time_created) meta.startedAt = new Date(session.time_created).toISOString()
    if (session.time_updated) meta.endedAt = new Date(session.time_updated).toISOString()
    meta.messageCount = messages.length
    meta.toolCallCount = toolCallCount
    if (session.cost != null) meta.costUsd = Number(session.cost)
    const tk = {
      ...(session.tokens_input != null ? { input: session.tokens_input } : {}),
      ...(session.tokens_output != null ? { output: session.tokens_output } : {}),
      ...(session.tokens_cache_read != null ? { cacheRead: session.tokens_cache_read } : {}),
      ...(session.tokens_cache_write != null ? { cacheWrite: session.tokens_cache_write } : {}),
      ...(session.tokens_reasoning != null ? { reasoning: session.tokens_reasoning } : {}),
    }
    if (Object.keys(tk).length) meta.tokens = tk
    return { meta, messages }
  } finally {
    db.close()
  }
}

export async function discoverOpenCodeSessions(
  cwd: string,
  since?: string,
  expectedId?: string,
  configDir?: string,
): Promise<ConversationCandidate[]> {
  const dbPath = openCodeDbPath(configDir)
  let db: SqliteDb
  try {
    db = await openReadonlySqlite(dbPath, "opencode")
  } catch (err) {
    // A missing db == opencode never ran here — a normal empty store, not a
    // discovery error (mirrors discoverHermesSessions).
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("database not found")) return []
    throw err
  }
  try {
    const rows = new Map<string, OpenCodeSessionRow>()
    for (const table of openCodeSessionTables(db)) {
      if (expectedId) {
        const row = withRetryOnBusy(
          () => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(expectedId) as unknown as OpenCodeSessionRow | undefined,
        )
        if (row) return [openCodeRowToCandidate(row)]
        continue
      }
      const matches = withRetryOnBusy(
        () => db.prepare(`SELECT * FROM ${table} WHERE directory = ?`).all(cwd) as unknown as OpenCodeSessionRow[],
      )
      for (const row of matches) {
        if (!rows.has(row.id)) rows.set(row.id, row)
      }
    }
    const sinceMs = since ? Date.parse(since) : NaN
    return [...rows.values()]
      .filter(r => {
        if (!Number.isFinite(sinceMs)) return true
        // Key off the conversation's START (time_created), never
        // time_updated — an OLD conversation whose time_updated moves at/
        // after the window boundary must not pass on that alone (#mis-bind).
        // A row with no time_created at all has an unprovable start and is
        // excluded rather than assumed to be in-window.
        if (r.time_created === undefined) return false
        return r.time_created >= sinceMs - 1000
      })
      .map(openCodeRowToCandidate)
  } finally {
    db.close()
  }
}

function openCodeRowToCandidate(row: OpenCodeSessionRow): ConversationCandidate {
  return {
    conversationId: row.id,
    ...(row.time_created ? { startedAt: new Date(row.time_created).toISOString() } : {}),
    ...(row.time_updated ? { lastActivityAt: new Date(row.time_updated).toISOString() } : {}),
    ...(row.title ? { preview: row.title } : {}),
  }
}
