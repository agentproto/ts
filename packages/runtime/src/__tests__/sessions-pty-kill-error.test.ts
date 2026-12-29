/**
 * A PTY stop failure must not disappear into an empty catch: on Windows
 * node-pty used to throw `Signals not supported on windows.` and the swallowed
 * error hid a leaked console host on every terminal session.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { createSessionsRegistry } from "../sessions/sessions.js"

function registryWithFailingPtyKill() {
  return createSessionsRegistry({
    persist: false,
    spawnPty: () => ({
      pid: 987_654_242,
      write: () => {},
      resize: () => {},
      kill: () => {
        throw new Error("Signals not supported on windows.")
      },
      onData: () => {},
      onExit: () => {},
    }),
  })
}

describe("PTY stop failures are reported", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("logs the error when kill() cannot stop the PTY", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const reg = registryWithFailingPtyKill()
    const desc = reg.spawnPty({
      workspaceSlug: "default",
      cwd: process.cwd(),
      argv: ["sh"],
      cols: 80,
      rows: 24,
    })

    expect(reg.kill(desc.id)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Signals not supported on windows."))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(desc.id))

    reg.shutdown()
  })

  it("logs the error when shutdown cannot stop a running PTY", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const reg = registryWithFailingPtyKill()
    const desc = reg.spawnPty({
      workspaceSlug: "default",
      cwd: process.cwd(),
      argv: ["sh"],
      cols: 80,
      rows: 24,
    })

    reg.shutdown()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Signals not supported on windows."))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(desc.id))
  })
})
