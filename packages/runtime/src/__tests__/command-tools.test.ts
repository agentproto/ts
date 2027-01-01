/**
 * Unit tests for command-tools.ts's session-based persistence wiring:
 *   - command_execute mints a kind:"command" session via
 *     registry.recordCommand and echoes its id back to the caller
 *   - the session's full result lands at its own events.jsonl
 *   - command_log_tail reads results back, by sessionId or by listing
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

// Control knob for the "no sandbox backend available" fail-closed path —
// `resolveCommandSandbox` is a pure platform probe (real sandbox-exec/bwrap),
// so the only way to exercise "configured but missing" portably is to mock
// it. `undefined` (the default) defers to the real probe; tests that need
// the missing-backend branch set it to `null`.
const sandboxOverride = vi.hoisted(() => ({
  backend: undefined as
    | undefined
    | null
    | { id: string; wrap: (argv: string[], policy: unknown) => string[] },
}))

vi.mock("@agentproto/command-sandbox", async importOriginal => {
  const actual =
    await importOriginal<typeof import("@agentproto/command-sandbox")>()
  return {
    ...actual,
    resolveCommandSandbox: () =>
      sandboxOverride.backend === undefined
        ? actual.resolveCommandSandbox()
        : sandboxOverride.backend,
  }
})

import { registerCommandTools, runCommand, withSanePath } from "../command-tools.js"
import { ensureCommandGuardShims } from "../command-guard-shim.js"
import { COMMAND_SANDBOX_MODE_ENV } from "@agentproto/command-sandbox"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

const fakeAgent = (): AgentSessionLike => ({
  sessionId: "acp-session-id",
  async *send() {
    yield { kind: "turn-end", reason: "completed" }
  },
  async cancel() {},
  async close() {},
})

async function buildHarness(
  workspace: string,
  registry: SessionsRegistry,
  opts?: Partial<Omit<Parameters<typeof registerCommandTools>[1], "workspace" | "registry">>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const { server } = await createMcpServer({ specs: [], name: "test", version: "0" })
  registerCommandTools(server, { workspace, registry, ...opts })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0" })
  await client.connect(clientTransport)

  return { client, close: () => client.close() }
}

function allowlist(
  workspace: string,
  commands: Array<string | { command: string; args?: string[] }>,
): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(
    join(workspace, ".agentproto", "allowed-commands.json"),
    JSON.stringify({ version: 1, commands }),
  )
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text: string }> }).content
  return content?.[0]?.text ?? "{}"
}

/** `recordCommand`'s JSONL body write is fire-and-forget — the session
 *  descriptor (and its id) is available the instant command_execute
 *  returns, but the on-disk write it kicked off may not have landed yet.
 *  Tests that immediately read it back via command_log_tail poll until
 *  `isReady` accepts the result, instead of a fixed delay — a fixed 20ms
 *  sleep flakes under CI load (the write genuinely hasn't landed yet). */
async function pollUntil<T>(
  read: () => Promise<T>,
  isReady: (value: T) => boolean,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (isReady(value)) return value
    if (Date.now() >= deadline) throw new Error("pollUntil timed out")
    await new Promise(res => setTimeout(res, 5))
  }
}

describe("command_execute → session-based persistence", () => {
  let workspace: string
  let registry: SessionsRegistry

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "command-tools-test-"))
    allowlist(workspace, ["node"])
    // persist:false skips writing sessions.json, but `persistPath` still
    // anchors the transcript-writer's base dir — omitting it would fall
    // back to the real `~/.agentproto/sessions`.
    registry = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
  })

  afterEach(async () => {
    // command_execute's log write (CommandLogEntry → ToolCallRecord) is
    // fire-and-forget under the workspace's sessions/ dir. Drain it BEFORE
    // rmSync, or the write races the removal — mkdir(recursive) re-creates a
    // dir rmSync just emptied (ENOTEMPTY on the parent rmdir) or appendFile
    // hits a dir already gone (ENOENT). maxRetries covers any straggler the
    // drain can't see (writes fired by other registries in the same test).
    await registry.settlePendingWrites()
    registry.shutdown()
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it("mints a kind:\"command\" session and echoes its id back to the caller", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hello-from-test')"] },
    })
    expect(result.isError).toBeFalsy()
    const { sessionId, exitCode, stdout } = JSON.parse(textOf(result))
    expect(exitCode).toBe(0)
    expect(stdout).toContain("hello-from-test")

    const desc = registry.get(sessionId)
    expect(desc?.kind).toBe("command")
    expect(desc?.status).toBe("exited")
    expect(desc?.argv).toEqual(["node", "-e", "console.log('hello-from-test')"])

    await close()
  })

  it("defaults origin to \"command_execute\" when the caller doesn't pass one", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.origin).toBe("command_execute")
    expect(desc?.callerSessionId).toBeUndefined()

    await close()
  })

  it("nests the minted session under the callerSessionId parent at parent.depth + 1", async () => {
    // The parent — the agent session that invoked this /mcp request —
    // registered itself first, at depth 2 under some root.
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: fakeAgent(),
      adapterSlug: "fake",
      parentSessionId: "sess_root00",
      depth: 2,
    })
    const { client, close } = await buildHarness(workspace, registry, {
      callerSessionId: parent.id,
    })
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.parentSessionId).toBe(parent.id)
    expect(desc?.callerSessionId).toBe(parent.id)
    expect(desc?.depth).toBe(3)

    await close()
  })

  it("stamps no depth when the callerSessionId parent can't be resolved", async () => {
    const { client, close } = await buildHarness(workspace, registry, {
      callerSessionId: "sess_missing0",
    })
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.parentSessionId).toBe("sess_missing0")
    expect(desc?.depth).toBe(0)

    await close()
  })

  it("passes an explicit origin through onto the minted session", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"], origin: "cowork" },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.origin).toBe("cowork")

    await close()
  })

  it("still records a nonzero-exit invocation as status \"error\"", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "process.exit(3)"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.status).toBe("error")
    expect(desc?.exitCode).toBe(3)

    await close()
  })

  it("command_log_tail(sessionId) reads back the full result for one invocation", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const exec = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('full-result')"] },
    })
    const { sessionId } = JSON.parse(textOf(exec))

    const { entry } = await pollUntil(
      async () => {
        const tail = await client.callTool({
          name: "command_log_tail",
          arguments: { sessionId },
        })
        return JSON.parse(textOf(tail))
      },
      result => result.entry !== null,
    )
    expect(entry).toMatchObject({ command: "node", exitCode: 0 })
    expect(entry.stdout).toContain("full-result")

    await close()
  })

  it("command_log_tail(sessionId) returns a null entry for a non-command session", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const tail = await client.callTool({
      name: "command_log_tail",
      arguments: { sessionId: "sess_doesnotexist" },
    })
    expect(JSON.parse(textOf(tail))).toEqual({ entry: null })
    await close()
  })

  it("command_log_tail lists recent invocations, newest last, respecting lastN", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    for (const n of [1, 2, 3]) {
      await client.callTool({
        name: "command_execute",
        arguments: { command: "node", args: ["-e", `console.log(${n})`] },
      })
    }
    const { entries } = await pollUntil(
      async () => {
        const result = await client.callTool({
          name: "command_log_tail",
          arguments: { lastN: 2 },
        })
        return JSON.parse(textOf(result)) as { entries: Array<{ stdout?: string }> }
      },
      result => result.entries.every(e => typeof e.stdout === "string"),
    )
    expect(entries).toHaveLength(2)
    // Strip ANSI color codes — FORCE_COLOR=1 in env leaks them into stdout.
    const stripAnsi = (s: string) => s.replace(/\u001b\[\d+m/g, "")
    expect(entries.map(e => stripAnsi(e.stdout!).trim())).toEqual(["2", "3"])

    await close()
  })

  it("command_log_tail returns an empty list for a workspace with no history", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({ name: "command_log_tail", arguments: {} })
    expect(JSON.parse(textOf(result))).toEqual({ entries: [] })
    await close()
  })
})

// A minimal in-process "agent" driver — enough to exercise
// transcript-writer.ts's real tool-call → tool-result → tool-call-record
// path (see transcript-writer.test.ts for its unit coverage) without
// standing up a real ACP adapter.
function fakeToolCallAgent(sessionId: string, tool: string, args: unknown): AgentSessionLike {
  return {
    sessionId,
    async *send() {
      yield { kind: "tool-call", toolCallId: "t1", toolName: tool, arguments: args }
      yield { kind: "tool-result", toolCallId: "t1", result: "ok", isError: false }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

describe("tool_calls_list — unified logger over the proxy + in-agent paths (PR 3)", () => {
  let workspace: string
  let registry: SessionsRegistry

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "tool-calls-list-test-"))
    allowlist(workspace, ["node"])
    registry = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
  })

  afterEach(async () => {
    await registry.settlePendingWrites()
    registry.shutdown()
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it("(sessionId) reads back the proxy path's ToolCallRecord", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const exec = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(exec))

    const { records } = await pollUntil(
      async () => {
        const result = await client.callTool({ name: "tool_calls_list", arguments: { sessionId } })
        return JSON.parse(textOf(result)) as { records: Array<Record<string, unknown>> }
      },
      result => result.records.length > 0,
    )
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      sessionId,
      tool: "command_execute",
      command: "node",
      exitCode: 0,
      isError: false,
    })
    expect(records[0]?.origin).toBe("command_execute")

    await close()
  })

  it("(sessionId) reads back an in-agent tool call's ToolCallRecord, joined with harness provenance", async () => {
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: fakeToolCallAgent("acp-tcl-1", "Bash", { command: "ls -la" }),
      adapterSlug: "fake-harness",
      origin: "vscode",
    })
    await registry.enqueuePrompt(desc.id, "go")

    const { client, close } = await buildHarness(workspace, registry)
    const { records } = await pollUntil(
      async () => {
        const result = await client.callTool({
          name: "tool_calls_list",
          arguments: { sessionId: desc.id },
        })
        return JSON.parse(textOf(result)) as { records: Array<Record<string, unknown>> }
      },
      result => result.records.length > 0,
    )
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      sessionId: desc.id,
      tool: "Bash",
      command: "ls -la",
      isError: false,
      harness: "fake-harness",
      origin: "vscode",
    })
    // No exitCode from the ACP boundary — proxy-only field.
    expect(records[0]?.exitCode).toBeUndefined()

    await close()
  })

  it("(no sessionId) unifies both a proxy call and an in-agent call, newest last, respecting lastN", async () => {
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: fakeToolCallAgent("acp-tcl-2", "Read", { file_path: "/tmp/x.ts" }),
      adapterSlug: "fake-harness",
    })
    await registry.enqueuePrompt(desc.id, "go")

    const { client, close } = await buildHarness(workspace, registry)
    await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })

    const { records } = await pollUntil(
      async () => {
        const result = await client.callTool({ name: "tool_calls_list", arguments: {} })
        return JSON.parse(textOf(result)) as { records: Array<Record<string, unknown>> }
      },
      result => result.records.length >= 2,
    )
    expect(records.map(r => r.tool).sort()).toEqual(["Read", "command_execute"])
    // Every record must carry which session it came from, unambiguously.
    expect(new Set(records.map(r => r.sessionId)).size).toBe(2)

    await close()
  })

  it("returns an empty list for a session with no recorded tool calls", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "tool_calls_list",
      arguments: { sessionId: "sess_doesnotexist" },
    })
    expect(JSON.parse(textOf(result))).toEqual({ records: [] })
    await close()
  })

  it("(fields) projects each record down to exactly the requested keys", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const exec = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(exec))

    const { records } = await pollUntil(
      async () => {
        const result = await client.callTool({
          name: "tool_calls_list",
          arguments: { sessionId, fields: ["tool", "sessionId"] },
        })
        return JSON.parse(textOf(result)) as { records: Array<Record<string, unknown>> }
      },
      result => result.records.length > 0,
    )
    expect(records).toHaveLength(1)
    expect(Object.keys(records[0] as object).sort()).toEqual(["sessionId", "tool"])
    expect(records[0]?.tool).toBe("command_execute")
    expect(records[0]?.sessionId).toBe(sessionId)
    // Projected fields the caller did not ask for must not leak through.
    expect(records[0]?.command).toBeUndefined()
    expect(records[0]?.exitCode).toBeUndefined()

    await close()
  })

  it("(full: true) is the legacy escape hatch — output identical to the default", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const exec = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(exec))

    const { records: fullRecords } = await pollUntil(
      async () => {
        const result = await client.callTool({
          name: "tool_calls_list",
          arguments: { sessionId, full: true },
        })
        return JSON.parse(textOf(result)) as { records: Array<Record<string, unknown>> }
      },
      result => result.records.length > 0,
    )
    const defaultResult = await client.callTool({
      name: "tool_calls_list",
      arguments: { sessionId },
    })
    const { records: defaultRecords } = JSON.parse(textOf(defaultResult)) as {
      records: Array<Record<string, unknown>>
    }
    // full: true must be byte-for-byte what the default returns.
    expect(JSON.stringify(fullRecords)).toBe(JSON.stringify(defaultRecords))
    // And both are FULL records — no projection, no preview.
    expect(Object.keys(defaultRecords[0] as object)).toContain("command")
    expect(Object.keys(defaultRecords[0] as object)).toContain("exitCode")
    expect(Object.keys(defaultRecords[0] as object)).toContain("durationMs")
    expect(Object.keys(defaultRecords[0] as object)).toContain("ts")

    await close()
  })
})

function sandboxConfig(workspace: string, json: string): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "command-sandbox.json"), json)
}

describe("command_execute → sandbox confinement default posture", () => {
  let workspace: string
  let registry: SessionsRegistry
  const originalEnv = process.env[COMMAND_SANDBOX_MODE_ENV]

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "command-tools-sandbox-test-"))
    allowlist(workspace, ["node"])
    registry = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
    sandboxOverride.backend = undefined
  })

  afterEach(async () => {
    // See the persistence block's afterEach: drain the fire-and-forget
    // command-log write before removing the workspace, else it races rmSync
    // (ENOTEMPTY / ENOENT). This is the flake this describe block hit in CI.
    await registry.settlePendingWrites()
    registry.shutdown()
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    sandboxOverride.backend = undefined
    if (originalEnv === undefined) delete process.env[COMMAND_SANDBOX_MODE_ENV]
    else process.env[COMMAND_SANDBOX_MODE_ENV] = originalEnv
  })

  it("defaults to unconfined (mode 'off') and warns loudly on every call, not once", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const { client, close } = await buildHarness(workspace, registry)
    for (const n of [1, 2]) {
      const result = await client.callTool({
        name: "command_execute",
        arguments: { command: "node", args: ["-e", `console.log(${n})`] },
      })
      expect(result.isError).toBeFalsy()
    }
    const unconfinedWarnings = errSpy.mock.calls.filter(call =>
      String(call[0]).includes("UNCONFINED"),
    )
    // Two calls, no dedup ⇒ two warnings — this is the "every run" nag, not
    // the one-time-per-basename interpreter warning.
    expect(unconfinedWarnings).toHaveLength(2)
    errSpy.mockRestore()
    await close()
  })

  it("fails CLOSED (refuses to run) when a mode is configured but no backend is available", async () => {
    sandboxConfig(workspace, JSON.stringify({ mode: "workspace" }))
    sandboxOverride.backend = null // simulate a platform with no sandbox-exec/bwrap
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('should not run')"] },
    })
    expect(result.isError).toBeTruthy()
    expect(textOf(result)).toContain("no sandbox backend is available")
    expect(textOf(result)).toContain("Refusing to run")
    await close()
  })

  it("the env override forces mode 'off' even when the workspace config asks for confinement", async () => {
    sandboxConfig(workspace, JSON.stringify({ mode: "workspace" }))
    sandboxOverride.backend = null // would fail closed under the file's mode…
    process.env[COMMAND_SANDBOX_MODE_ENV] = "off" // …but the env escape hatch wins
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('unblocked')"] },
    })
    expect(result.isError).toBeFalsy()
    const { stdout } = JSON.parse(textOf(result))
    expect(stdout).toContain("unblocked")
    await close()
  })

  it("wraps and still runs successfully when 'workspace' mode is configured and a real backend exists", async () => {
    if (!existsSync("/usr/bin/sandbox-exec") && !existsSync("/usr/bin/bwrap")) return
    sandboxConfig(workspace, JSON.stringify({ mode: "workspace" }))
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('confined-ok')"] },
    })
    expect(result.isError).toBeFalsy()
    const { stdout, exitCode } = JSON.parse(textOf(result))
    expect(exitCode).toBe(0)
    expect(stdout).toContain("confined-ok")
    await close()
  })
})

describe("command_execute → argv-level allowlist matching (Gap 10)", () => {
  let workspace: string
  let registry: SessionsRegistry

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "command-tools-argv-test-"))
    registry = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
  })

  afterEach(async () => {
    await registry.settlePendingWrites()
    registry.shutdown()
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it("a plain basename string entry stays unconstrained — any argv is allowed (backward compat)", async () => {
    allowlist(workspace, ["node"])
    const { client, close } = await buildHarness(workspace, registry)
    const a = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('a')"] },
    })
    const b = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["--version"] },
    })
    expect(a.isError).toBeFalsy()
    expect(b.isError).toBeFalsy()
    await close()
  })

  it("an argv-constrained entry allows a matching prefix and denies a non-matching one", async () => {
    allowlist(workspace, [{ command: "node", args: ["-e"] }])
    const { client, close } = await buildHarness(workspace, registry)

    const allowed = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('yes')"] },
    })
    expect(allowed.isError).toBeFalsy()
    const { stdout } = JSON.parse(textOf(allowed))
    expect(stdout).toContain("yes")

    const denied = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["--version"] },
    })
    expect(denied.isError).toBeTruthy()
    expect(textOf(denied)).toContain("argv doesn't match any allowed pattern")

    await close()
  })

  it("denies a basename that has no allowlist entry at all, same message shape as before", async () => {
    allowlist(workspace, [{ command: "git", args: ["status"] }])
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "1"] },
    })
    expect(result.isError).toBeTruthy()
    expect(textOf(result)).toContain("is not in the allowlist")
    await close()
  })

  it("mixes constrained and unconstrained entries for the SAME basename — the unconstrained one wins (any args allowed)", async () => {
    allowlist(workspace, ["node", { command: "node", args: ["-e"] }])
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["--version"] },
    })
    expect(result.isError).toBeFalsy()
    await close()
  })

  it("distinct constrained entries for the same basename allow either matching prefix (\"git status\" vs \"git log\")", async () => {
    allowlist(workspace, [
      { command: "node", args: ["-e", "process.stdout.write('status')"] },
      { command: "node", args: ["-e", "process.stdout.write('log')"] },
    ])
    const { client, close } = await buildHarness(workspace, registry)

    const status = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "process.stdout.write('status')"] },
    })
    expect(status.isError).toBeFalsy()

    const log = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "process.stdout.write('log')"] },
    })
    expect(log.isError).toBeFalsy()

    const push = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "process.stdout.write('push')"] },
    })
    expect(push.isError).toBeTruthy()

    await close()
  })
})

describe("command_execute → callerSessionId provenance (Gap 7)", () => {
  let workspace: string
  let registry: SessionsRegistry

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "command-tools-caller-test-"))
    allowlist(workspace, ["node"])
    registry = createSessionsRegistry({ persistPath: join(workspace, "sessions.json"), persist: false })
  })

  afterEach(async () => {
    await registry.settlePendingWrites()
    registry.shutdown()
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it("records the mounting registration's callerSessionId onto every command session it mints", async () => {
    const { client, close } = await buildHarness(workspace, registry, {
      callerSessionId: "sess_caller123",
    })
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.callerSessionId).toBe("sess_caller123")
    await close()
  })

  it("leaves callerSessionId unset when the registration carries none (today's plain /mcp mount)", async () => {
    const { client, close } = await buildHarness(workspace, registry)
    const result = await client.callTool({
      name: "command_execute",
      arguments: { command: "node", args: ["-e", "console.log('hi')"] },
    })
    const { sessionId } = JSON.parse(textOf(result))
    const desc = registry.get(sessionId)
    expect(desc?.callerSessionId).toBeUndefined()
    await close()
  })
})

describe("withSanePath — hardens a spawned child's PATH against a narrow inherited one", () => {
  it("appends missing standard bin dirs after whatever PATH already has", () => {
    const result = withSanePath({ PATH: "/some/custom/bin" })
    expect(result.PATH).toBe(
      "/some/custom/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin",
    )
  })

  it("does not duplicate a default dir that's already present", () => {
    const result = withSanePath({ PATH: "/usr/bin:/custom" })
    expect(result.PATH?.split(":").filter(d => d === "/usr/bin")).toHaveLength(1)
  })

  it("builds a full default PATH when none was inherited at all", () => {
    const result = withSanePath({})
    expect(result.PATH).toBe(
      "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin",
    )
  })

  it("returns the same env reference untouched when PATH already covers every default", () => {
    const env = {
      PATH: "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin",
    }
    expect(withSanePath(env)).toBe(env)
  })

  it("never drops other env vars (HOME, etc.) alongside the PATH merge", () => {
    const result = withSanePath({ PATH: "/custom", HOME: "/Users/test" })
    expect(result.HOME).toBe("/Users/test")
  })
})

describe("runCommand — resolves a tool that's only on a default dir, not the inherited PATH", () => {
  it("finds /bin/echo even when the caller's PATH is scoped to an unrelated dir", async () => {
    const originalPath = process.env.PATH
    process.env.PATH = "/some/nonexistent/scoped/bin"
    try {
      const result = await runCommand({
        command: "echo",
        args: ["hardened-path-ok"],
        cwd: tmpdir(),
        timeoutMs: 5000,
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toBe("hardened-path-ok")
    } finally {
      process.env.PATH = originalPath
    }
  })
})

/** Resolve `true` once `pid` no longer exists (a signal-0 probe throws
 * ESRCH), or `false` if it's still alive after `timeoutMs`. Same-user
 * spawns, so an EPERM (process alive, not ours) can't happen here. */
async function waitForPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true // ESRCH — the process is gone
    }
    if (Date.now() >= deadline) return false
    await new Promise(r => setTimeout(r, 50))
  }
}

describe("runCommand — timeouts are honest and reap the whole process group", () => {
  it("marks timedOut + appends guidance naming the cap when the timeoutMs fires", async () => {
    const result = await runCommand({
      command: "sleep",
      args: ["30"],
      cwd: tmpdir(),
      timeoutMs: 300,
    })
    // New machine-readable flag: a caller no longer has to string-match a
    // signal to know a timeout from any other SIGTERM — which is the whole
    // point, since the OS reports the real "SIGTERM" here and the synthetic
    // "SIGTERM-timeout" marker is only the fallback when close carries no
    // signal at all.
    expect(result.timedOut).toBe(true)
    // Either way it's a SIGTERM-family kill (back-compat marker unchanged).
    expect(result.signal).toContain("SIGTERM")
    // The human note names the effective cap and steers to a persistent
    // session that outlives the RPC.
    expect(result.stderr).toContain("killed after 300ms")
    expect(result.stderr).toContain("agentproto sessions start")
  })

  // POSIX-only: process groups (and the negative-pid kill) don't exist on
  // Windows, where `detached` degrades to a plain child kill.
  it.skipIf(process.platform === "win32")(
    "kills a slow grandchild's process group, not just the direct child",
    async () => {
      // `bash -c` runs with job control OFF, so the backgrounded `sleep`
      // shares bash's process group — a group-targeted kill reaps it, while a
      // child-only kill would SIGTERM `bash` and orphan `sleep` (reparented to
      // init, still ticking). We echo the background pid so we can prove it's
      // actually gone rather than merely trusting a prompt return.
      const result = await runCommand({
        command: "bash",
        args: ["-c", "sleep 30 & echo $!; wait"],
        cwd: tmpdir(),
        timeoutMs: 300,
      })
      expect(result.timedOut).toBe(true)
      const grandchildPid = Number(result.stdout.trim())
      expect(Number.isInteger(grandchildPid)).toBe(true)
      // SIGTERM to the group fells `sleep` at once; allow the OS a beat to
      // reap it before asserting the pid is gone.
      expect(await waitForPidGone(grandchildPid, 2_000)).toBe(true)
    },
  )
})

describe("runCommand: an abort signal kills the process group (tool job cancel)", () => {
  it.skipIf(process.platform === "win32")("kills the child and its grandchild when the signal aborts", async () => {
    const ctl = new AbortController()
    const started = Date.now()
    const run = runCommand({
      command: "bash",
      args: ["-c", "sleep 30 & echo $!; wait"],
      cwd: tmpdir(),
      timeoutMs: 60_000,
      signal: ctl.signal,
    })
    setTimeout(() => ctl.abort(), 300)
    const result = await run
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.timedOut).toBe(false)
    expect(result.signal).toContain("SIGTERM")
    const grandchildPid = Number(result.stdout.trim())
    expect(Number.isInteger(grandchildPid)).toBe(true)
    expect(await waitForPidGone(grandchildPid, 2_000)).toBe(true)
  })

  /** Spy on process.kill: a `0` probe of a process group answers `groupAlive`; SIGKILLs are recorded and passed through. */
  const stubKill = (groupAlive: boolean | (() => boolean)) => {
    const kills: string[] = []
    const realKill = process.kill.bind(process)
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, sig?: string | number) => {
      if (sig === 0 && pid < 0) {
        if (typeof groupAlive === "function" ? groupAlive() : groupAlive) return true
        const err = new Error("kill ESRCH") as NodeJS.ErrnoException
        err.code = "ESRCH"
        throw err
      }
      if (sig === "SIGKILL") kills.push(String(pid))
      return realKill(pid, sig as never)
    }) as typeof process.kill)
    return { kills, restore: () => spy.mockRestore() }
  }

  it.skipIf(process.platform === "win32")("sends no SIGKILL to a process group that is already gone", async () => {
    const stub = stubKill(false)
    try {
      const ctl = new AbortController()
      const run = runCommand({ command: "sleep", args: ["30"], cwd: tmpdir(), timeoutMs: 60_000, signal: ctl.signal })
      setTimeout(() => ctl.abort(), 200)
      await run
      await new Promise(r => setTimeout(r, 2_400))
      expect(stub.kills).toEqual([])
    } finally {
      stub.restore()
    }
  }, 10_000)

  it.skipIf(process.platform === "win32")("sends no SIGKILL when the group was alive at close but is gone when the fallback fires", async () => {
    const t0 = Date.now()
    const stub = stubKill(() => Date.now() - t0 < 1_500)
    try {
      const ctl = new AbortController()
      const run = runCommand({ command: "sleep", args: ["30"], cwd: tmpdir(), timeoutMs: 60_000, signal: ctl.signal })
      setTimeout(() => ctl.abort(), 200)
      await run
      await new Promise(r => setTimeout(r, 2_400))
      expect(stub.kills).toEqual([])
    } finally {
      stub.restore()
    }
  }, 10_000)

  it.skipIf(process.platform === "win32")("still sends the SIGKILL fallback while the process group is alive", async () => {
    const stub = stubKill(true)
    try {
      const ctl = new AbortController()
      const run = runCommand({ command: "sleep", args: ["30"], cwd: tmpdir(), timeoutMs: 60_000, signal: ctl.signal })
      setTimeout(() => ctl.abort(), 200)
      await run
      await new Promise(r => setTimeout(r, 2_400))
      expect(stub.kills.length).toBe(1)
    } finally {
      stub.restore()
    }
  }, 10_000)

  it.skipIf(process.platform === "win32")("still reaps a grandchild that ignores SIGTERM after the direct child closed", async () => {
    const ctl = new AbortController()
    const run = runCommand({
      command: "bash",
      args: ["-c", "(trap '' TERM; exec sleep 30) >/dev/null 2>&1 & echo $!; wait"],
      cwd: tmpdir(),
      timeoutMs: 60_000,
      signal: ctl.signal,
    })
    setTimeout(() => ctl.abort(), 300)
    const result = await run
    const grandchildPid = Number(result.stdout.trim())
    expect(Number.isInteger(grandchildPid)).toBe(true)
    try {
      // The direct child is gone, the grandchild ignored SIGTERM; the SIGKILL fallback still fires.
      expect(await waitForPidGone(grandchildPid, 5_000)).toBe(true)
    } finally {
      try {
        process.kill(grandchildPid, "SIGKILL")
      } catch {
        /* already gone */
      }
    }
  }, 15_000)

  it("does not start a process for a signal that is already aborted", async () => {
    const ctl = new AbortController()
    ctl.abort()
    const result = await runCommand({ command: "sleep", args: ["30"], cwd: tmpdir(), timeoutMs: 60_000, signal: ctl.signal })
    expect(result.signal).toContain("SIGTERM")
  })
})

describe("pr_open → target workspace, allowlist + caller scope", () => {
  // `daemon` is the daemon's boot workspace (where the MCP mount lives);
  // `repoB` is a DIFFERENT repo the target session works in.
  let daemon: string
  let repoB: string
  let registry: SessionsRegistry

  beforeEach(() => {
    daemon = mkdtempSync(join(tmpdir(), "pr-open-daemon-"))
    repoB = mkdtempSync(join(tmpdir(), "pr-open-repo-b-"))
    registry = createSessionsRegistry({ persistPath: join(daemon, "sessions.json"), persist: false })
  })

  afterEach(async () => {
    await registry.settlePendingWrites()
    registry.shutdown()
    for (const dir of [daemon, repoB]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const deliveryTarget = { checkoutDir: "/workspace/repo", branch: "wt/x", baseSha: "a".repeat(40) }

  /** A host session working in `cwd`. */
  const spawnIn = (cwd: string, over: { parentSessionId?: string } = {}) =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd,
      agentSession: fakeAgent(),
      adapterSlug: "fake",
      sandboxDeliveryTarget: deliveryTarget,
      ...over,
    }).id

  /** A sandbox (box) session of workspace `slug`: its cwd is in the box. */
  const spawnBox = (
    slug: string,
    over: { parentSessionId?: string; sandboxCheckpointOverride?: { refPrefix?: string } | false } = {},
  ) =>
    registry.spawnAgent({
      workspaceSlug: slug,
      cwd: "/home/user/workspace",
      agentSession: fakeAgent(),
      adapterSlug: "fake",
      sandboxId: "sbx_1",
      sandboxDeliveryTarget: deliveryTarget,
      ...over,
    }).id

  /** A fake gh that records where each call ran. */
  const fakeGh = () => {
    const calls: Array<{ args: readonly string[]; cwd: string }> = []
    const run = async (args: readonly string[], cwd: string) => {
      calls.push({ args, cwd })
      if (args[1] === "create") return { exitCode: 0, stdout: "https://github.com/o/b/pull/7\n" }
      return { exitCode: 1, stdout: "" }
    }
    return { run, calls }
  }

  const openPr = async (
    sessionId: string,
    opts: { callerSessionId?: string; gh?: ReturnType<typeof fakeGh>; slugs?: Record<string, string> } = {},
  ) => {
    const { client, close } = await buildHarness(daemon, registry, {
      ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
      ghRunner: (opts.gh ?? fakeGh()).run,
      loadWorkspaces: async () => ({
        version: 1,
        workspaces: Object.entries(opts.slugs ?? {}).map(([slug, path]) => ({ slug, path })),
      }) as never,
    })
    try {
      return await client.callTool({ name: "pr_open", arguments: { sessionId, title: "t", body: "b" } })
    } finally {
      await close()
    }
  }

  it("runs gh in the target session's own workspace, not the daemon's", async () => {
    allowlist(repoB, ["gh"])
    const gh = fakeGh()
    const res = await openPr(spawnIn(repoB), { gh })
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(textOf(res))).toMatchObject({ opened: true, number: 7 })
    const create = gh.calls.find(c => c.args[1] === "create")!
    expect(create.cwd).toBe(repoB)
    expect(gh.calls.every(c => c.cwd === repoB)).toBe(true)
  })

  it("checks the TARGET workspace's allowlist: the daemon workspace allowing gh is not enough", async () => {
    allowlist(daemon, ["gh"])
    const gh = fakeGh()
    const res = await openPr(spawnIn(repoB), { gh })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain("'gh' is not in the allowlist")
    expect(textOf(res)).toContain(join(repoB, ".agentproto", "allowed-commands.json"))
    expect(gh.calls).toEqual([])
  })

  it("for a sandbox session, runs gh in the host checkout of its workspace and uses that allowlist", async () => {
    allowlist(daemon, ["gh"])
    const gh = fakeGh()
    // repoB is not allowlisted: refused although the daemon allows gh.
    const refused = await openPr(spawnBox("repo-b"), { gh, slugs: { "repo-b": repoB } })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain(join(repoB, ".agentproto", "allowed-commands.json"))
    expect(gh.calls).toEqual([])

    allowlist(repoB, ["gh"])
    const ok = await openPr(spawnBox("repo-b"), { gh, slugs: { "repo-b": repoB } })
    expect(ok.isError).toBeFalsy()
    expect(gh.calls.find(c => c.args[1] === "create")!.cwd).toBe(repoB)

    // A box whose workspace has no registered host checkout: refused.
    const orphan = await openPr(spawnBox("unknown"), { gh })
    expect(orphan.isError).toBe(true)
    expect(textOf(orphan)).toContain("has no registered host checkout")
  })

  it("reads the checkpoint under the TARGET session's own refPrefix override", async () => {
    allowlist(repoB, ["gh"])
    const calls: Array<{ args: readonly string[]; cwd: string }> = []
    const run = async (args: readonly string[], cwd: string) => {
      calls.push({ args, cwd })
      if (args[1] === "create") return { exitCode: 0, stdout: "https://github.com/o/b/pull/7\n" }
      if (args[1] === "view" && args.includes("headRefName")) return { exitCode: 0, stdout: "wt/x\n" }
      if (args[1] === "view" && args.includes("commits")) return { exitCode: 0, stdout: "work\n" }
      if (args[1] === "view") return { exitCode: 0, stdout: "body\n" }
      return { exitCode: 1, stdout: "" }
    }
    const res = await openPr(spawnBox("repo-b", { sandboxCheckpointOverride: { refPrefix: "custom/" } }), {
      gh: { run, calls },
      slugs: { "repo-b": repoB },
    })
    expect(res.isError).toBeFalsy()
    // The delivery pushed to `custom/wt/x`, the stamp must read THAT ref,
    // not the legacy `agentproto-checkpoint/wt/x`.
    expect(calls.some(c => c.args[0] === "api" && String(c.args[1]).endsWith("custom/wt/x"))).toBe(true)
    expect(calls.some(c => c.args[0] === "api" && String(c.args[1]).includes("agentproto-checkpoint/"))).toBe(false)
  })

  it("the command_execute stamp reads the checkpoint under the configured refPrefix", async () => {
    // The legacy stamping lane must read the checkpoint from the SAME
    // namespace the delivery pushed to, the daemon's global default here.
    const binDir = mkdtempSync(join(tmpdir(), "pr-stamp-gh-"))
    writeFileSync(join(binDir, "gh"), "#!/bin/sh\necho 'https://github.com/o/b/pull/9'\n", { mode: 0o755 })
    const oldPath = process.env.PATH
    process.env.PATH = `${binDir}:${oldPath ?? ""}`
    try {
      allowlist(daemon, ["gh"])
      spawnIn(daemon)
      const calls: Array<readonly string[]> = []
      const run = async (args: readonly string[]) => {
        calls.push(args)
        if (args[0] === "api") return { exitCode: 0, stdout: "cp\n\nAgentproto-Session: sess_box_gone\n" }
        if (args[1] === "view" && args.includes("headRefName")) return { exitCode: 0, stdout: "wt/box-work\n" }
        if (args[1] === "view" && args.includes("commits")) return { exitCode: 0, stdout: "work\n" }
        if (args[1] === "view") return { exitCode: 0, stdout: "body\n" }
        return { exitCode: 0, stdout: "" }
      }
      const { client, close } = await buildHarness(daemon, registry, {
        ghRunner: run,
        checkpointRefPrefix: "global/cp/",
      })
      const res = await client.callTool({
        name: "command_execute",
        arguments: { command: "gh", args: ["pr", "create", "--title", "t", "--body", "b"] },
      })
      expect(res.isError).toBeFalsy()
      expect(calls.some(c => c[0] === "api" && String(c[1]).endsWith("global/cp/wt/box-work"))).toBe(true)
      await close()
    } finally {
      process.env.PATH = oldPath
      rmSync(binDir, { recursive: true, force: true })
    }
  })

  it("refuses when gh is allowlisted only for other subcommands", async () => {
    allowlist(repoB, [{ command: "gh", args: ["pr", "view"] }])
    const gh = fakeGh()
    const res = await openPr(spawnIn(repoB), { gh })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain("not for `gh pr create`")
    expect(gh.calls).toEqual([])
  })

  it("lets the target itself, its ancestors and the operator open; refuses anyone else", async () => {
    allowlist(repoB, ["gh"])
    const orchestrator = spawnIn(repoB)
    const child = spawnIn(repoB, { parentSessionId: orchestrator })
    const grandchild = spawnIn(repoB, { parentSessionId: child })
    const stranger = spawnIn(repoB)

    for (const [target, caller] of [
      [grandchild, grandchild],
      [grandchild, child],
      [grandchild, orchestrator],
      [grandchild, undefined],
    ] as const) {
      const res = await openPr(target, caller ? { callerSessionId: caller } : {})
      expect(res.isError).toBeFalsy()
    }
    for (const [target, caller] of [
      [grandchild, stranger],
      [orchestrator, child],
    ] as const) {
      const gh = fakeGh()
      const res = await openPr(target, { callerSessionId: caller, gh })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain(`session ${caller} may only open a PR for itself or for a session it spawned`)
      expect(gh.calls).toEqual([])
    }
  })
})

describe.skipIf(process.platform === "win32")("runCommand: command guard", () => {
  let root: string
  let realDir: string
  let shimDir: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "command-tools-guard-"))
    realDir = join(root, "real")
    mkdirSync(realDir)
    writeFileSync(join(realDir, "pnpm"), "#!/bin/sh\necho real\n")
    chmodSync(join(realDir, "pnpm"), 0o755)
    // The package-wide setup turns the guard off; these tests turn it back on,
    // without what a guarded `pnpm test` or an agent session passes down.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("AGENTPROTO_COMMAND_GUARD") || name === "AGENTPROTO_SESSION_ID") vi.stubEnv(name, undefined)
    }
    vi.stubEnv("AGENTPROTO_HOME", join(root, "home"))
    vi.stubEnv("PATH", realDir)
    shimDir = await ensureCommandGuardShims({ baseDir: join(root, "shims"), home: join(root, "home") })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const probe = (timeoutMs: number) =>
    runCommand({
      command: "sh",
      args: ["-c", 'command -v pnpm; echo "$AGENTPROTO_COMMAND_GUARD_CALLER $AGENTPROTO_COMMAND_GUARD_MAX_WAIT $AGENTPROTO_SESSION_ID"'],
      cwd: root,
      timeoutMs,
      guardShimDir: shimDir,
      env: { AGENTPROTO_SESSION_ID: "sess_cmd" },
    })

  it("resolves the shims before the real binaries, with its caller and a wait of half its timeout", async () => {
    const result = await probe(60_000)
    expect(result.stdout.trim().split("\n")).toEqual([join(shimDir, "pnpm"), "command-execute 30 sess_cmd"])
  })

  it("never raises a shorter max wait, and leaves the command alone when the guard is off", async () => {
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_MAX_WAIT", "7")
    expect((await probe(60_000)).stdout).toContain("command-execute 7 sess_cmd")
    const guardDir = join(root, "home", "command-guard")
    mkdirSync(guardDir, { recursive: true })
    writeFileSync(join(guardDir, "mode"), "off\n")
    expect((await probe(60_000)).stdout.trim().split("\n")).toEqual([join(realDir, "pnpm"), " 7 sess_cmd"])
  })

  it("a command that never gets a slot is refused with 75 before its own timeout", async () => {
    const guardDir = join(root, "home", "command-guard")
    mkdirSync(guardDir, { recursive: true })
    writeFileSync(join(guardDir, "mode"), "active\n")
    // Left by a parent command that has ended: it must not skip the queue.
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_ADMITTED", "1")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_LOAD", "1,12")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_MEMORY", "10,60")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_SLOTS", "1")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_POLL_MS", "50")
    const holder = spawn("/bin/sleep", ["60"])
    try {
      const slot = join(guardDir, "slot-locks", "slot")
      mkdirSync(slot, { recursive: true })
      writeFileSync(join(slot, "info.json"), JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString(), token: "t", command: "pnpm build" }))
      const result = await runCommand({ command: "pnpm", args: ["build"], cwd: root, timeoutMs: 6_000, guardShimDir: shimDir })
      expect(result).toMatchObject({ exitCode: 75, timedOut: false })
      expect(result.stdout).not.toContain("real")
    } finally {
      holder.kill("SIGKILL")
    }
  }, 20_000)
})
