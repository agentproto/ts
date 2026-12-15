import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { buildLoginCopy } from "../box-login-bridge.js"
import { readOpenCodeV2Login } from "../opencode-login.js"

let dir: string | undefined
afterEach(() => {
  vi.unstubAllEnvs()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it("uses the selected V2 OAuth credential and redacts its refresh token for the box", async () => {
  dir = mkdtempSync(join(tmpdir(), "opencode-login-"))
  const path = join(dir, "opencode.db")
  vi.stubEnv("OPENCODE_DB", path)
  const db = new DatabaseSync(path)
  db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)")
  const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)")
  const oauth = { type: "oauth", access: "selected-access", refresh: "host-refresh", expires: 4_102_444_800_000 }
  insert.run("old", "openai", 0, 20, JSON.stringify({ ...oauth, access: "other-access" }))
  insert.run("selected", "openai", 1, 10, JSON.stringify({ ...oauth, metadata: { accountID: "test-account" } }))
  insert.run("anthropic", "anthropic", 1, 30, JSON.stringify({ type: "key", key: "test-api-key" }))
  db.close()
  const login = await readOpenCodeV2Login("openai-oauth")
  expect(login?.access).toBe("selected-access")
  const copy = buildLoginCopy({
    recipe: "opencode",
    methodId: "openai-oauth",
    keep: ["openai.type", "openai.access", "openai.refresh", "openai.expires", "openai.accountId"],
    expiresPath: "openai.expires",
  }, login!.document)
  expect(copy.ok && JSON.parse(copy.body)).toEqual({
    openai: { ...oauth, refresh: "", accountId: "test-account" },
  })
  await expect(readOpenCodeV2Login("anthropic-oauth")).rejects.toThrow("no active OAuth login for anthropic")
})
