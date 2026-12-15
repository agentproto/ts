import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { openSqlite } from "@agentproto/provider-kit"

interface OpenCodeCredential {
  type?: string
  access?: string
  refresh?: string
  expires?: number
  metadata?: { accountID?: string; enterpriseUrl?: string }
}

/**
 * Read the active OpenCode 2 subscription login for the selected provider.
 * The bridge accepts the legacy auth.json shape, which OpenCode 2 imports
 * when initializing a fresh database. The caller applies its redaction
 * rules before sending that document to a sandbox.
 */
export async function readOpenCodeV2Login(
  methodId: string | undefined,
): Promise<{ access: string; document: string } | undefined> {
  const provider = methodId === "openai-oauth" ? "openai" : "anthropic"
  const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  const filename = process.env.OPENCODE_DB ?? "opencode.db"
  if (filename === ":memory:") throw new Error("OpenCode has no persistent credential store")
  const path = resolve(data, "opencode", filename)
  if (!existsSync(path)) return undefined

  const db = await openSqlite(path, { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get()) {
      return undefined
    }
    // Match OpenCode's selection, including its legacy rows with no active flag.
    const row = db.prepare(`
      SELECT value FROM credential WHERE integration_id = ?
      ORDER BY active DESC, time_created DESC, id DESC LIMIT 1
    `).get(provider) as { value: string } | undefined
    let value: OpenCodeCredential | undefined
    if (row) {
      try {
        value = JSON.parse(row.value) as OpenCodeCredential
      } catch {
        throw new Error("OpenCode's active credential record is invalid")
      }
    }
    // A migrated database is authoritative. A stale v1 file must not make
    // the daemon accept API key billing under a subscription profile.
    if (value?.type !== "oauth" || typeof value.access !== "string" || !value.access.trim()) {
      throw new Error(`OpenCode has no active OAuth login for ${provider}`)
    }
    const { access, refresh, expires, metadata } = value
    const document = JSON.stringify({
      [provider]: {
        type: "oauth",
        access,
        refresh,
        expires,
        ...(metadata?.accountID ? { accountId: metadata.accountID } : {}),
        ...(metadata?.enterpriseUrl ? { enterpriseUrl: metadata.enterpriseUrl } : {}),
      },
    })
    return { access, document }
  } finally {
    db.close()
  }
}
