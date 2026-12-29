import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runSandboxWatch } from "../commands/sandbox-watch.js"
import { runSandbox } from "../commands/sandbox.js"

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "swatch-"))
  dirs.push(d)
  return d
}
function capture() {
  let out = ""
  let err = ""
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => ((out += s), true)) as never)
  vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => ((err += s), true)) as never)
  return { out: () => out, err: () => err }
}

describe("agentproto sandbox watch", () => {
  it("never runs without a notifier", async () => {
    const c = capture()
    const code = await runSandboxWatch(["sbx1", "--health-command", "true", "--history-command", "true"])
    expect(code).toBe(2)
    expect(c.err()).toMatch(/never runs silent/)
  })

  it("needs a health and a history command", async () => {
    const c = capture()
    expect(await runSandboxWatch(["sbx1", "--notify-file", "/dev/null"])).toBe(2)
    expect(c.err()).toMatch(/--health-command and --history-command/)
  })

  it("a hold is never open-ended, can be set, shown and released", async () => {
    const dir = tmp()
    const c = capture()
    expect(await runSandboxWatch(["hold", "sbx1", "--state-dir", dir])).toBe(2)
    expect(c.err()).toMatch(/never open-ended/)
    expect(await runSandboxWatch(["hold", "sbx1", "--for", "30m", "--reason", "activation", "--state-dir", dir])).toBe(0)
    expect(await runSandboxWatch(["status", "sbx1", "--state-dir", dir])).toBe(0)
    expect(JSON.parse(c.out().split("\n").slice(1).join("\n")).hold.reason).toBe("activation")
    expect(await runSandboxWatch(["release", "sbx1", "--state-dir", dir])).toBe(0)
  })

  it("bad flags and a bad messages file are usage errors (exit 2), not stack traces", async () => {
    const c = capture()
    expect(await runSandboxWatch(["sbx1", "--nope"])).toBe(2)
    expect(c.err()).toMatch(/Unknown option/)
    vi.stubEnv("E2B_API_KEY", "test-key")
    expect(await runSandboxWatch(["sbx1", "--notify-file", "/dev/null", "--health-command", "true", "--history-command", "true", "--messages-file", "/nonexistent.json"])).toBe(2)
    expect(c.err()).toMatch(/--messages-file/)
  })

  it("watch --help prints the watch usage", async () => {
    const c = capture()
    expect(await runSandbox(["watch", "--help"])).toBe(0)
    expect(c.out()).toMatch(/--history-command/)
  })

  it("treats --help after the option terminator as a box ID", async () => {
    const c = capture()
    expect(await runSandbox(["watch", "--", "--help"])).toBe(2)
    expect(c.err()).toMatch(/a notifier is required/)
  })

  it("reports an ambiguous command argument as a usage error", async () => {
    const c = capture()
    expect(await runSandbox(["watch", "sbx1", "--startup-command", "--help"])).toBe(2)
    expect(c.err()).toMatch(/--startup-command/)
  })

  it("rejects a messages file whose values are not strings", async () => {
    vi.stubEnv("E2B_API_KEY", "test-key")
    const c = capture()
    const f = join(tmp(), "m.json")
    writeFileSync(f, JSON.stringify({ down: 3 }))
    const code = await runSandboxWatch(["sbx1", "--health-command", "true", "--history-command", "true", "--notify-file", join(tmp(), "n"), "--messages-file", f])
    expect(code).toBe(2)
    expect(c.err()).toMatch(/must be a string/)
  })

  it("rejects a messages file with an unknown key (a typo would silently keep the English text) and lists the known keys", async () => {
    vi.stubEnv("E2B_API_KEY", "test-key")
    const c = capture()
    const f = join(tmp(), "m.json")
    writeFileSync(f, JSON.stringify({ down: "x", "back-lostt": "y" }))
    const code = await runSandboxWatch(["sbx1", "--health-command", "true", "--history-command", "true", "--notify-file", join(tmp(), "n"), "--messages-file", f])
    expect(code).toBe(2)
    expect(c.err()).toMatch(/unknown key "back-lostt".*back-lost.*back-unsure.*action-restart/)
  })
})
