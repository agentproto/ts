import { afterEach, describe, expect, it, vi } from "vitest"

const calls: { name: string; args: Record<string, unknown> }[] = []
let reply: (name: string) => unknown | Promise<unknown> = () => ({})

vi.mock("../commands/workflow.js", () => ({
  mcpToolCall: async (_endpoint: unknown, name: string, args: Record<string, unknown>) => {
    calls.push({ name, args })
    return reply(name)
  },
  withDaemon: async () => ({ ok: false, code: 1 }),
}))

import { provisionBundledApp } from "../commands/maintain.js"

const endpoint = { url: "http://127.0.0.1:1", token: undefined } as never
const opts = { command: "steward", label: "session-steward", dir: "/bundle/session-steward" }

let written = ""
function capture(): void {
  written = ""
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
    written += String(chunk)
    return true
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  calls.length = 0
  reply = () => ({})
})

describe("provisionBundledApp", () => {
  it("installed: goes on without a word, through app_provision", async () => {
    capture()
    reply = () => ({ appId: "@acme/steward", action: "installed" })
    expect(await provisionBundledApp(endpoint, opts)).toBe(true)
    expect(calls).toEqual([{ name: "app_provision", args: { dir: "/bundle/session-steward" } }])
    expect(written).toBe("")
  })

  it("kept as installed by hand: one line says what is installed and how to switch, and the command goes on", async () => {
    capture()
    reply = () => ({ appId: "@acme/steward", action: "kept", reason: "installed-by-hand", installedVersion: "1.2.0", offeredVersion: "1.3.0", installedDir: "/my/checkout" })
    expect(await provisionBundledApp(endpoint, opts)).toBe(true)
    expect(written).toBe("agentproto steward: kept the installed @acme/steward 1.2.0 from /my/checkout (this command ships 1.3.0). To switch: agentproto app install @acme/steward.\n")
    expect(calls.map(c => c.name)).toEqual(["app_provision"])
  })

  it("kept for another reason: the daemon's message is shown", async () => {
    capture()
    reply = () => ({ appId: "@acme/steward", action: "kept", reason: "folder-unavailable", message: "its folder cannot be read right now" })
    expect(await provisionBundledApp(endpoint, opts)).toBe(true)
    expect(written).toBe("agentproto steward: its folder cannot be read right now\n")
  })

  it("refused: the command cannot go on, and says why", async () => {
    capture()
    reply = () => ({ appId: "@acme/steward", action: "refused", reason: "refused", refusal: { code: "acme-no-right", reason: "No right is recorded." } })
    expect(await provisionBundledApp(endpoint, opts)).toBe(false)
    expect(written).toContain("No right is recorded.")
  })

  it("an error other than an unknown tool fails, with no fallback", async () => {
    capture()
    for (const message of ["app_provision: Cannot read the app", "app_provision: the workflow tool x was not found"]) {
      calls.length = 0
      reply = () => {
        throw new Error(message)
      }
      expect(await provisionBundledApp(endpoint, opts)).toBe(false)
      expect(calls.map(c => c.name)).toEqual(["app_provision"])
    }
    expect(written).toContain("failed to install the session-steward app")
  })

  it("a daemon without app_provision gets app_install", async () => {
    capture()
    reply = name => {
      if (name === "app_provision") throw new Error('daemon replied with a JSON-RPC error: {"message":"Tool app_provision not found"}')
      return { appId: "@acme/steward" }
    }
    expect(await provisionBundledApp(endpoint, opts)).toBe(true)
    expect(calls.map(c => c.name)).toEqual(["app_provision", "app_install"])
    expect(written).toBe("")
  })

  it("the fallback keeps the old handling of a worktree re-point and of a failure", async () => {
    capture()
    reply = name => {
      if (name === "app_provision") throw new Error("Tool app_provision not found")
      throw new Error("app_install: worktree-repoint-refused: ...")
    }
    expect(await provisionBundledApp(endpoint, opts)).toBe(true)
    expect(written).toContain("kept the installed session-steward app (not re-pointed into this worktree")
    capture()
    reply = name => {
      if (name === "app_provision") throw new Error("Tool app_provision not found")
      throw new Error("app_install: boom")
    }
    expect(await provisionBundledApp(endpoint, opts)).toBe(false)
    expect(written).toContain("failed to install the session-steward app: app_install: boom")
  })
})
