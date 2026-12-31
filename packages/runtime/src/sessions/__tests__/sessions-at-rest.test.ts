import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { bucketSessionsFile, migrateLegacySessionsFile, readBucketRows, writeBucketSnapshot } from "../../workspace-buckets.js"
import { createBucketWriter } from "../bucket-writer.js"
import { readHistorySnapshot } from "../history-snapshot.js"
import { createSessionsRegistry } from "../sessions.js"
import { sealKeyPath, sealRow, unsealRow } from "../sessions-at-rest.js"

// Fake values only: what must never reach disk in clear.
const SECRETS = ["env-secret-AAA", "header-secret-BBB", "--token=arg-secret-CCC", "url-secret-DDD", "resume-secret-EEE"]

const row = (id: string) => ({
  id,
  kind: "agent-cli",
  status: "exited",
  startedAt: "2026-01-01T00:00:00.000Z",
  workspaceSlug: "demo",
  label: "keep me",
  mcpServers: [
    { name: "local", transport: "stdio", ref: "npx", args: [SECRETS[2]!], env: { API_KEY: SECRETS[0]! } },
    { name: "remote", transport: "http", ref: `https://example.test/mcp?key=${SECRETS[3]}`, headers: { Authorization: SECRETS[1]! } },
  ],
  ptyResumeEnv: { PROVIDER_KEY: SECRETS[4]! },
})

const mode = (path: string): number => statSync(path).mode & 0o777
const expectSealed = (path: string): void => {
  const text = readFileSync(path, "utf8")
  for (const secret of SECRETS) expect(text).not.toContain(secret)
  expect(text).toContain("API_KEY")
  expect(mode(path)).toBe(0o600)
}

describe.skipIf(process.platform === "win32")("sessions.json at rest", () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sessions-at-rest-"))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  it("seals secret values, round-trips them and leaves the input alone", () => {
    const input = row("a")
    const sealed = sealRow(input, home)
    for (const secret of SECRETS) expect(JSON.stringify(sealed)).not.toContain(secret)
    expect(input).toEqual(row("a"))
    expect(unsealRow(sealed, home)).toEqual(row("a"))
    expect(sealRow(sealed, home)).toEqual(sealed)
    expect(sealRow(row("a"), home)).toEqual(sealed)
    expect(mode(sealKeyPath(home))).toBe(0o600)
  })

  it("creates no key for rows that carry nothing secret", () => {
    sealRow({ id: "a", label: "x" }, home)
    expect(existsSync(sealKeyPath(home))).toBe(false)
  })

  it("keeps a value sealed when the key is gone", () => {
    const sealed = sealRow(row("a"), home)
    expect(unsealRow(sealed, join(home, "elsewhere"))).toEqual(sealed)
  })

  it("writes bucket files 0600 and sealed, through both writers", async () => {
    const root = join(home, "workspaces")
    await writeBucketSnapshot(root, "demo", { savedAt: "now", sessions: [row("a")] })
    const file = bucketSessionsFile(root, "demo")
    expectSealed(file)
    const bytes = readFileSync(file, "utf8")
    await createBucketWriter().write(root, "demo", "now", [row("a")], () => false)
    expect(readFileSync(file, "utf8")).toBe(bytes)
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
    // A merge re-reads sealed rows and writes them back without sealing twice.
    await writeBucketSnapshot(root, "demo", { savedAt: "now", sessions: readBucketRows(root, "demo") })
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
  })

  it("narrows a pre-existing 0644 file and its copies without changing history", () => {
    const file = join(home, "sessions.json")
    const text = JSON.stringify({ sessions: [row("a")] })
    for (const path of [file, `${file}.corrupt-1`, `${file}.tmp.1.1`]) {
      writeFileSync(path, text)
      chmodSync(path, 0o644)
    }
    expect(readHistorySnapshot(file)).toEqual([row("a")])
    for (const path of [file, `${file}.corrupt-1`, `${file}.tmp.1.1`]) {
      expect(mode(path)).toBe(0o600)
      expect(readFileSync(path, "utf8")).toBe(text)
    }
  })

  it("narrows the legacy global file even once migration has run", () => {
    const legacyFile = join(home, "sessions.json")
    const root = join(home, "workspaces")
    mkdirSync(root)
    writeFileSync(join(root, ".migration.json"), "{}")
    writeFileSync(legacyFile, "{}")
    chmodSync(legacyFile, 0o644)
    migrateLegacySessionsFile({ root, legacyFile, registered: new Set() })
    expect(mode(legacyFile)).toBe(0o600)
    expect(readFileSync(legacyFile, "utf8")).toBe("{}")
  })

  it("restores, rewrites and restores again through the registry", async () => {
    const persistPath = join(home, "sessions.json")
    writeFileSync(persistPath, JSON.stringify({ sessions: [row("a")] }))
    chmodSync(persistPath, 0o644)
    for (let boot = 0; boot < 2; boot++) {
      const registry = createSessionsRegistry({ persistPath })
      expect(mode(persistPath)).toBe(0o600)
      expect(registry.get("a")?.mcpServers).toEqual(row("a").mcpServers)
      expect(registry.get("a")?.label).toBe("keep me")
      registry.shutdown()
      await registry.settlePendingWrites()
      expectSealed(persistPath)
    }
  })

  it("restores sealed rows from a partitioned registry", async () => {
    const bucketsRoot = join(home, "workspaces")
    await writeBucketSnapshot(bucketsRoot, "default", { savedAt: "now", sessions: [row("a")] })
    const registry = createSessionsRegistry({ bucketsRoot, workspacesConfigPath: join(home, "workspaces.json") })
    expect(registry.get("a")?.mcpServers).toEqual(row("a").mcpServers)
    registry.shutdown()
    await registry.settlePendingWrites()
    expectSealed(bucketSessionsFile(bucketsRoot, "default"))
  })
})
