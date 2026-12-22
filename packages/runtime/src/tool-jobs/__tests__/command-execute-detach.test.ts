/**
 * command_execute under the detach wrapper: a synchronous call is never bound to the request's
 * abort signal (a dropped client must not kill a long command); a detached one is killed by
 * tool_job_cancel.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerCommandTools } from "../../command-tools.js"
import { createSessionsRegistry, type SessionsRegistry } from "../../sessions/sessions.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import { registerToolJobTools } from "../tools.js"
import { withToolDetach } from "../with-tool-detach.js"
import type { DetachSetting } from "../types.js"

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

let workspace: string
let sessions: SessionsRegistry

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "cmd-detach-"))
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
  sessions = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
})
afterEach(async () => {
  await sessions.settlePendingWrites()
  sessions.shutdown()
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function harness(config: Record<string, DetachSetting>) {
  const raw = new McpServer({ name: "t", version: "0" })
  const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
  const server = withToolDetach(raw, {
    callerSessionId: "sess_a",
    registry,
    resolve: resolveDetach,
    injectsArgument: () => false,
    settings: () => ({ config }),
  })
  registerToolJobTools(server, { registry, callerSessionId: "sess_a" })
  registerCommandTools(server, { workspace, registry: sessions })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return client
}

const script = (pidFile: string, doneFile: string, ms: number) =>
  `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(doneFile)}, 'x'), ${ms})`

describe("command_execute and the request abort signal", () => {
  it("a synchronous call survives an aborted request", async () => {
    const client = await harness({ "agentproto/command_execute": { mode: "never" } })
    const pidFile = join(workspace, "pid")
    const doneFile = join(workspace, "done")
    const ctl = new AbortController()
    const p = client
      .callTool({ name: "command_execute", arguments: { command: "node", args: ["-e", script(pidFile, doneFile, 1200)] } }, undefined, { signal: ctl.signal })
      .catch(() => "aborted")
    await sleep(500)
    ctl.abort()
    expect(await p).toBe("aborted")
    await sleep(1_500)
    expect(existsSync(doneFile)).toBe(true)
  }, 15_000)

  it("a detached call is killed by tool_job_cancel", async () => {
    const client = await harness({ "agentproto/command_execute": { mode: "always" } })
    const pidFile = join(workspace, "pid")
    const doneFile = join(workspace, "done")
    const res = parse(await client.callTool({ name: "command_execute", arguments: { command: "node", args: ["-e", script(pidFile, doneFile, 4000)] } }))
    expect(res.detached).toBe(true)
    for (let i = 0; i < 40 && !existsSync(pidFile); i++) await sleep(50)
    const pid = Number(readFileSync(pidFile, "utf8"))
    const cancel = parse(await client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } }))
    expect(cancel).toMatchObject({ cancelled: true, stopped: true })
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    expect(alive).toBe(false)
    await sleep(500)
    expect(existsSync(doneFile)).toBe(false)
  }, 15_000)
})
