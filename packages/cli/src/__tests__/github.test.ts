import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { runGithub } from "../commands/github.js"

test("dispatches all GitHub App profile verbs and excludes key contents from output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "github-cli-"))
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  const metadata = { ref: "example", owner: "example", appId: 12, installationId: 34, enabled: true }
  const store = {
    connect: vi.fn(async () => metadata),
    list: vi.fn(async () => [metadata]),
    verify: vi.fn(async () => metadata),
    remove: vi.fn(async () => true),
  }
  try {
    const keyFile = join(directory, "input.pem")
    await writeFile(keyFile, "synthetic-private-key")
    expect(await runGithub([
      "connect", "example", "--app-id", "12", "--installation-id", "34",
      "--owner", "example", "--key-file", keyFile,
    ], store)).toBe(0)
    expect(store.connect).toHaveBeenCalledWith(
      { ref: "example", owner: "example", appId: 12, installationId: 34 }, "synthetic-private-key",
    )
    expect(await runGithub(["list"], store)).toBe(0)
    expect(await runGithub(["verify", "example"], store)).toBe(0)
    expect(await runGithub(["remove", "example"], store)).toBe(0)
    expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-private-key")
  } finally {
    log.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})
