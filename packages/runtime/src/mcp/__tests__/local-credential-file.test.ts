import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolveImportConnection } from "../import-resolve.js"
import type { ImportedMcpEntry } from "../imports.js"

const url = "http://127.0.0.1:8123/mcp"
const fixture: ImportedMcpEntry = {
  id: "local:test", alias: "test", addedAt: "2026-01-01",
  resolve: "snapshot", subsession: "aip-59",
  snapshot: { id: "local:test", name: "test", source: "workspace", scope: "local",
    type: "http", url, headers: { Authorization: "<secretRef>" } },
  secretRefs: { headers: { Authorization: "host-file:test" } },
}
const authorization = "Bearer fake-credential"
let home: string
let path: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "mcp-credential-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  const dir = join(home, "mcp-credentials")
  await mkdir(dir, { mode: 0o700 })
  path = join(dir, "test.json")
  await writeFile(path, JSON.stringify({ url, value: authorization }), { mode: 0o600 })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

describe.skipIf(process.geteuid === undefined)("operator-provisioned loopback import authorization", () => {
  it("injects the header only at connection time", async () => {
    const config = await resolveImportConnection(fixture)
    expect(config.config.headers).toEqual({ Authorization: authorization })
    expect(JSON.stringify(fixture)).not.toContain(authorization)
  })

  it("supports IPv6 loopback and legacy imports with implicit snapshot resolution", async () => {
    const ipv6Url = "http://[::1]:8123/mcp"
    await writeFile(path, JSON.stringify({ url: ipv6Url, value: authorization }))
    const { config } = await resolveImportConnection({
      ...fixture, resolve: undefined, snapshot: { ...fixture.snapshot, url: ipv6Url },
    })
    expect(config.headers).toEqual({ Authorization: authorization })
  })

  it("rejects host-file references in environment variables without a snapshot fallback", async () => {
    const { config, stale } = await resolveImportConnection({
      ...fixture,
      snapshot: { ...fixture.snapshot, env: { TOKEN: "fake-snapshot-fallback" } },
      secretRefs: { env: { TOKEN: "host-file:test" } },
    })
    expect(config.env?.TOKEN).toBeUndefined()
    expect(stale?.reason).toContain("secret-unresolved: env.TOKEN")
  })

  it("refuses a different URL, live resolution, and a different alias", async () => {
    for (const entry of [
      { ...fixture, snapshot: { ...fixture.snapshot, url: "http://127.0.0.1:8124/mcp" } },
      { ...fixture, snapshot: { ...fixture.snapshot, url: "https://example.com/mcp" } },
      { ...fixture, resolve: "live" as const },
      { ...fixture, alias: "other" },
    ]) {
      const config = await resolveImportConnection(entry)
      expect(config.config.headers?.Authorization).toBeUndefined()
    }
  })

  it("drops unsafe files and never uses their snapshot fallback", async () => {
    const withFallback = { ...fixture, snapshot: { ...fixture.snapshot, headers: { Authorization: "Bearer forbidden" } } }
    await chmod(path, 0o644)
    expect((await resolveImportConnection(withFallback)).config.headers?.Authorization).toBeUndefined()
    await rm(path)
    const target = join(home, "outside.json")
    await writeFile(target, JSON.stringify({ url, value: authorization }), { mode: 0o600 })
    await symlink(target, path)
    expect((await resolveImportConnection(withFallback)).config.headers?.Authorization).toBeUndefined()
  })
})
