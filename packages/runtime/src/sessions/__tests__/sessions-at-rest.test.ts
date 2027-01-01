import { randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { bucketDir, bucketSessionsFile, migrateLegacySessionsFile, readBucketRows, writeBucketSnapshot } from "../../workspace-buckets.js"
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

/** Replaces the home's seal key, the way an operator rotating it would. */
const rotateKey = (home: string): void => {
  const keyPath = sealKeyPath(home)
  mkdirSync(dirname(keyPath), { recursive: true })
  writeFileSync(`${keyPath}.next`, randomBytes(32), { mode: 0o600 })
  renameSync(`${keyPath}.next`, keyPath)
}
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
    // Re-sealing a value this key already opens does not seal it twice.
    expect(sealRow(sealed, home)).toEqual(sealed)
    expect(mode(sealKeyPath(home))).toBe(0o600)
  })

  it("gives equal secrets different ciphertext, and still opens both", () => {
    const first = sealRow(row("a"), home)
    const second = sealRow(row("a"), home)
    expect(JSON.stringify(second)).not.toBe(JSON.stringify(first))
    // Same secret in two rows of one snapshot is not visibly the same secret.
    const carried = JSON.stringify({ rows: [first, second] })
    expect(carried.match(/"Authorization":"[^"]+"/g)?.length).toBe(2)
    expect(new Set(carried.match(/agentproto-sealed:v1:[A-Za-z0-9_-]+/g)).size).toBe(
      carried.match(/agentproto-sealed:v1:[A-Za-z0-9_-]+/g)?.length,
    )
    expect(unsealRow(first, home)).toEqual(row("a"))
    expect(unsealRow(second, home)).toEqual(row("a"))
  })

  it("leaves a rotated-key ciphertext alone across a persist, and reopens it once the key is back", async () => {
    const root = join(home, "workspaces")
    await writeBucketSnapshot(root, "demo", { savedAt: "now", sessions: [row("a")] })
    const file = bucketSessionsFile(root, "demo")
    const before = readFileSync(file, "utf8")
    const keyPath = sealKeyPath(home)
    const originalKey = readFileSync(keyPath)

    // Under a new key the row cannot be opened; the persist must not wrap it,
    // or the restored key would only unwrap an outer layer of ciphertext.
    rotateKey(home)
    const rows = readHistorySnapshot(file, home)
    await writeBucketSnapshot(root, "demo", { savedAt: "later", sessions: rows })
    const after = readFileSync(file, "utf8")
    expect(after.match(/agentproto-sealed:v1:[A-Za-z0-9_-]+/g)).toEqual(
      before.match(/agentproto-sealed:v1:[A-Za-z0-9_-]+/g),
    )
    expect(after).not.toContain(SECRETS[0]!)

    // Restoring the original key still recovers the secrets.
    const restore = `${keyPath}.restore`
    writeFileSync(restore, originalKey, { mode: 0o600 })
    renameSync(restore, keyPath)
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
  })

  it("does not throw on boot when the key file is a symlink", () => {
    const other = join(home, "other")
    const sealedRow = sealRow(row("a"), other)
    const file = join(home, "sessions.json")
    writeFileSync(file, JSON.stringify({ sessions: [sealedRow] }))
    mkdirSync(join(home, "keys"), { recursive: true })
    symlinkSync(sealKeyPath(other), sealKeyPath(home))
    expect(() => readHistorySnapshot(file, home)).not.toThrow()
    expect(readHistorySnapshot(file, home)).toEqual([sealedRow])
  })

  it("narrows a wide key file, and refuses a symlinked one", () => {
    const keyPath = sealKeyPath(home)
    mkdirSync(dirname(keyPath), { recursive: true })
    writeFileSync(keyPath, randomBytes(32))
    chmodSync(keyPath, 0o644)
    const sealed = sealRow(row("a"), home)
    expect(mode(keyPath)).toBe(0o600)
    expect(unsealRow(sealed, home)).toEqual(row("a"))

    const linkedHome = join(home, "linked-home")
    mkdirSync(join(linkedHome, "keys"), { recursive: true })
    symlinkSync(keyPath, sealKeyPath(linkedHome))
    expect(() => sealRow(row("a"), linkedHome)).toThrow(/symlink/)
  })

  it("re-reads a rotated key instead of trusting its cache", () => {
    const sealed = sealRow(row("a"), home)
    expect(unsealRow(sealed, home)).toEqual(row("a"))
    rotateKey(home)
    // The old secret is unreadable under the new key, and it is not rewritten
    // in clear: it stays sealed for whoever restores the old key.
    expect(unsealRow(sealed, home)).toEqual(sealed)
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
    // Unchanged rows are not rewritten, even though a rewrite would seal them
    // under fresh IVs: the change test is on the row text, not the ciphertext.
    const writer = createBucketWriter()
    expect(await writer.write(root, "demo", "now", [row("a")], () => false)).toBe("written")
    const once = readFileSync(file, "utf8")
    expect(await writer.write(root, "demo", "later", [row("a")], () => false)).toBe("skipped")
    expect(readFileSync(file, "utf8")).toBe(once)
    expect(writer.stats).toEqual({ skipped: 1, written: 1 })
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

  it("seals an existing plaintext bucket on its next write", async () => {
    const root = join(home, "workspaces")
    mkdirSync(bucketDir(root, "demo"), { recursive: true })
    const file = bucketSessionsFile(root, "demo")
    writeFileSync(file, JSON.stringify({ savedAt: "old", sessions: [row("a")] }, null, 2))
    chmodSync(file, 0o644)
    // On disk in clear, and it reads back as the row it is — the permission
    // narrowing alone does not seal it.
    expect(readFileSync(file, "utf8")).toContain(SECRETS[0]!)
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
    await createBucketWriter().write(root, "demo", "now", [row("a")], () => false)
    expectSealed(file)
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
  })

  it("replaces a stale tmp file instead of promoting its old mode", async () => {
    // A fresh module instance restarts the tmp counter, so the stale file below
    // is the exact path the next write computes (same process, so same pid).
    vi.resetModules()
    const buckets = await import("../../workspace-buckets.js")
    const root = join(home, "workspaces")
    const target = buckets.bucketSessionsFile(root, "demo")
    const stale = `${target}.tmp.${process.pid}.1`
    mkdirSync(bucketDir(root, "demo"), { recursive: true })
    writeFileSync(stale, "stale")
    chmodSync(stale, 0o644)
    await buckets.writeBucketSnapshot(root, "demo", { savedAt: "now", sessions: [row("a")] })
    const text = readFileSync(target, "utf8")
    expect(text).not.toContain("stale")
    expect(mode(target)).toBe(0o600)
    expect(existsSync(stale)).toBe(false)
  })

  it("rewrites a bucket when the key changed under a running writer", async () => {
    const root = join(home, "workspaces")
    const file = bucketSessionsFile(root, "demo")
    const writer = createBucketWriter()
    expect(await writer.write(root, "demo", "now", [row("a")], () => false)).toBe("written")
    const once = readFileSync(file, "utf8")
    expect(await writer.write(root, "demo", "later", [row("a")], () => false)).toBe("skipped")
    rotateKey(home)
    // Same rows, new key: the bytes on disk are no longer what this process
    // would write, so the skip must not apply.
    expect(await writer.write(root, "demo", "later", [row("a")], () => false)).toBe("written")
    const twice = readFileSync(file, "utf8")
    expect(twice).not.toBe(once)
    expect(readHistorySnapshot(file, home)).toEqual([row("a")])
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
