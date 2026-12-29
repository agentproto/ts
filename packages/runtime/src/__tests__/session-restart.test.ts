/**
 * Unit tests for the `session_restart` MCP tool (session-tools.ts).
 *
 * Mirrors what `agentproto sessions restart <id>` does on the CLI, but
 * in-process: look up a (possibly historical) descriptor, pick a resume
 * strategy via the shared `decideRestartStrategy` (resume-strategies.ts),
 * and respawn. Covers the four branches of that decision tree end-to-end
 * through the MCP tool surface:
 *   - pty-native  (claude-code with a captured resume id)
 *   - agent/ACP   (adapter with no native strategy, resume via adapterSessionId)
 *   - restarting a still-alive vs. already-dead session (no liveness gate)
 *   - unsupported (generic `command` session)
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync, mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerSessionTools } from "../session-tools.js"
import { claudeCodeProjectDir } from "../conversations/conversation-store.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { resolveContextContinuityPolicy } from "../lifecycle/context-continuity.js"
import { spawningCallerContext, type SpawningCallerContext } from "../spawn/caller-context.js"
import type {
  AgentSessionLike,
  AgentSessionResumer,
  AgentStreamEvent,
  PtyFactory,
  PtyProcess,
  SessionsRegistry,
} from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { AdapterAuthDescriptor, DeclaredAdapterOption, SpawnDefaultsConfig } from "../config/spawn-defaults.js"

let acpCounter = 0
function fakeAgentSession(prefix: string): AgentSessionLike {
  return {
    sessionId: `${prefix}_${acpCounter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

/** Records every `startSession` call so tests can assert on
 *  resumeSessionId / cwd / model without spying on internals. */
function makeResolver(opts: {
  /** When set, the FIRST call with a `resumeSessionId` throws this
   *  message (simulates the adapter rejecting an unknown/never-
   *  persisted resume id) — the tool should retry without it. */
  rejectResumeOnce?: boolean
  /** Make the first resume attempt die the way a wrapper that takes its
   *  TRANSPORT down mid-`session/load` does: the ACP SDK rejects the pending
   *  RPC with its connection-close error, which says nothing about the id
   *  being rejected. This is how `session_restart` of a transport-dead
   *  session failed in the field (2026-09-25, `sess_950d1251`) — the
   *  fresh-spawn fallback never fired and the operator got an error and no
   *  session. */
  closeConnectionOnResumeOnce?: boolean
  /** Manifest-declared `capabilities.resumable`, surfaced on the resolved
   *  adapter descriptor exactly like `AgentAdapterResolver.resumable` in
   *  production — stamped onto the NEW descriptor by `restartAgentSession`. */
  resumable?: boolean
  /** Manifest-declared `capabilities.nativeTerminalResume`, surfaced on the
   *  resolved adapter descriptor exactly like
   *  `AgentAdapterResolver.nativeTerminalResume` in production. */
  nativeTerminalResume?: boolean
  /** Manifest-declared options, surfaced like `AgentAdapterResolver.declaredOptions`. */
  declaredOptions?: readonly DeclaredAdapterOption[]
  /** Manifest-declared `routeSelection`, surfaced like `AgentAdapterResolver.routeSelection`. */
  routeSelection?: "free" | "derived-from-model"
  /** Manifest-declared auth descriptor, surfaced like
   *  `AgentAdapterResolver.authDescriptor` — drives the pty-native
   *  billing-auth re-resolution tests below. Omitted (like every other
   *  test in this file) ⇒ `resolveResumeAuth` short-circuits to `{}`,
   *  same as an adapter with no billing-auth at all (hermes). */
  authDescriptor?: AdapterAuthDescriptor
  /** Called inside every `startSession`, before it resolves: what an ACP
   *  adapter that lists the gateway's tools during `session/new` sees. */
  onStart?: (sessOpts: { configDir?: string }) => void
} = {}): {
  resolver: AgentAdapterResolver
  calls: Array<{
    adapter: string
    cwd: string
    resumeSessionId?: string
    posture?: string | { harnessModeId: string }
    contextProfile?: string
    options?: Record<string, boolean | number | string>
    model?: string
  }>
} {
  const calls: Array<{
    adapter: string
    cwd: string
    resumeSessionId?: string
    posture?: string | { harnessModeId: string }
    contextProfile?: string
    options?: Record<string, boolean | number | string>
    model?: string
  }> = []
  let rejected = false
  const resolver: AgentAdapterResolver = async slug => ({
    async startSession(sessOpts) {
      opts.onStart?.(sessOpts)
      calls.push({
        adapter: slug,
        cwd: sessOpts.cwd,
        ...(sessOpts.resumeSessionId ? { resumeSessionId: sessOpts.resumeSessionId } : {}),
        ...(sessOpts.posture !== undefined ? { posture: sessOpts.posture } : {}),
        ...(sessOpts.contextProfile ? { contextProfile: sessOpts.contextProfile } : {}),
        ...(sessOpts.options ? { options: sessOpts.options } : {}),
        ...(sessOpts.model ? { model: sessOpts.model } : {}),
      })
      if (opts.rejectResumeOnce && sessOpts.resumeSessionId && !rejected) {
        rejected = true
        throw new Error("Resource not found")
      }
      if (opts.closeConnectionOnResumeOnce && sessOpts.resumeSessionId && !rejected) {
        rejected = true
        // Verbatim the message `@agentclientprotocol/sdk`'s `Connection.close`
        // rejects every pending request with.
        throw new Error("ACP connection closed")
      }
      return fakeAgentSession(slug)
    },
    commandPreview: `mock-${slug}`,
    ...(opts.resumable !== undefined ? { resumable: opts.resumable } : {}),
    ...(opts.nativeTerminalResume !== undefined
      ? { nativeTerminalResume: opts.nativeTerminalResume }
      : {}),
    ...(opts.declaredOptions ? { declaredOptions: opts.declaredOptions } : {}),
    ...(opts.routeSelection ? { routeSelection: opts.routeSelection } : {}),
    ...(opts.authDescriptor ? { authDescriptor: opts.authDescriptor } : {}),
  })
  return { resolver, calls }
}

function makeFakePtyFactory(): PtyFactory {
  return (): PtyProcess => ({
    pid: 987_654_242,
    write: () => {},
    resize: () => {},
    kill: () => {},
    onData: () => {},
    onExit: () => {},
  })
}

/** Records the argv + env every PTY spawn actually received — used by the
 *  env-threading tests below, which need to see what `session_restart`'s
 *  `pty-native`/`pty-plain` branch passed `registry.spawnPty`, not just the
 *  resulting descriptor (the descriptor doesn't echo `env`). */
function makeRecordingPtyFactory(): {
  factory: PtyFactory
  calls: Array<{ argv: string[]; env: Record<string, string> | undefined }>
} {
  const calls: Array<{ argv: string[]; env: Record<string, string> | undefined }> = []
  const factory: PtyFactory = opts => {
    calls.push({ argv: [opts.command, ...opts.args], env: opts.env })
    return {
      pid: 987_654_242,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: () => {},
      onExit: () => {},
    }
  }
  return { factory, calls }
}

async function buildHarness(
  resolverOpts: Parameters<typeof makeResolver>[0] = {},
  // Real persistence (round-trip through sessions.json) only when a caller
  // passes a path — the reload/persistence tests below need it, everything
  // else stays in-memory-only like before.
  persistPath?: string,
  // Override the PTY factory — the env-threading tests need
  // `makeRecordingPtyFactory()` to see what `session_restart` actually
  // passed `registry.spawnPty`. Defaults to the plain fake used everywhere
  // else so existing call sites are unaffected.
  ptyFactory?: PtyFactory,
  // Stub for config.json's `defaults` block — the pty-native billing-auth
  // tests need this so `resolveResumeAuth` never touches the real
  // `~/.agentproto/config.json` (same seam `session-restart-auth.test.ts`
  // exercises directly against `restartAgentSession`). Omitted ⇒ falls
  // through to the real `loadConfig`, unchanged for every other test here.
  loadDefaultsConfig?: () => Promise<SpawnDefaultsConfig | undefined>,
  // The registry's in-place resume hook — the in-place-restart tests below
  // need it so `triggerResume` actually re-spawns the adapter (every other
  // test omits it, same as a daemon embedding without the hook: the in-place
  // attempt then no-ops and the new-id path below is unchanged).
  resumeAgent?: AgentSessionResumer,
): Promise<{
  client: Client
  registry: SessionsRegistry
  calls: Array<{ adapter: string; cwd: string; resumeSessionId?: string }>
  close: () => Promise<void>
}> {
  const sessionEvents = createSessionEventBus()
  const { resolver, calls } = makeResolver(resolverOpts)
  const registry = createSessionsRegistry({
    sessionEvents,
    ...(persistPath ? { persistPath } : { persist: false }),
    spawnPty: ptyFactory ?? makeFakePtyFactory(),
    ...(resumeAgent ? { resumeAgent } : {}),
  })
  const { server } = await createMcpServer({ specs: [], name: "test", version: "0" })

  registerSessionTools(server, {
    workspace: process.cwd(),
    registry,
    resolveAgentAdapter: resolver,
    ptyEnabled: true,
    ...(loadDefaultsConfig ? { loadDefaultsConfig } : {}),
  })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0" })
  await client.connect(clientTransport)

  return { client, registry, calls, close: () => client.close() }
}

function toolJson(result: any): Record<string, unknown> {
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}"
  return JSON.parse(text)
}

describe("session_restart", () => {
  it("pty-native: respawns via the provider's native resume command when preferNativeTerminal opts in (an ACP-origin session never defaults there — see the origin-gate describe block below)", async () => {
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    // Simulate the output sniffer having captured `claude --resume <id>`
    // from the prior session's exit line.
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.resumeVia).toBe("resumed via claude --resume")
    expect(desc.kind).toBe("terminal")
    expect(desc.pty).toBe(true)
    expect(desc.argv).toEqual([
      "claude",
      "--resume",
      "0e483f81-1a44-4bec-9667-b37158450296",
    ])

    await close()
    registry.shutdown()
  })

  it("origin gate (root-cause fix): an ACP-origin claude-code session defaults to ACP-level resume, NEVER a surprise terminal — even with nativeTerminalResume + a captured resume id", async () => {
    const { client, registry, calls, close } = await buildHarness({ nativeTerminalResume: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    // Simulate the output sniffer having captured a native resume id too —
    // this alone must NOT be enough to mode-switch an ACP-origin session
    // into a terminal (the "restart starts a terminal but it doesn't work"
    // bug: the isolated CLAUDE_CONFIG_DIR was never TUI-onboarded).
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("agent-cli")
    expect(desc.resumeVia).toBe("resumed via ACP")
    const retry = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(toolJson(retry).id).toBe(desc.id)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.resumeSessionId).toBe(prev.adapterSessionId)

    await close()
    registry.shutdown()
  })

  it("origin gate opt-in: preferNativeTerminal:true still reaches pty-native for an ACP-origin claude-code session", async () => {
    const { client, registry, calls, close } = await buildHarness({ nativeTerminalResume: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("terminal")
    expect(desc.pty).toBe(true)
    expect(desc.argv).toEqual([
      "claude",
      "--resume",
      "0e483f81-1a44-4bec-9667-b37158450296",
    ])
    // The opt-in never touched the ACP call path.
    expect(calls).toHaveLength(0)

    await close()
    registry.shutdown()
  })

  it("origin gate: a session that was ITSELF already a raw PTY still gets pty-native by default, no opt-in needed", async () => {
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true },
      undefined,
      factory,
    )

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    // Simulate this row having ALREADY been through a pty-native hop once
    // (or otherwise genuinely originating as a real terminal) — same
    // mutation style the other tests in this file use to simulate sniffer
    // capture (`prev.resumeMetadata = ...`).
    prev.pty = true
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("terminal")
    expect(ptyCalls).toHaveLength(1)
    expect(ptyCalls[0]?.argv).toEqual([
      "claude",
      "--resume",
      "0e483f81-1a44-4bec-9667-b37158450296",
    ])

    await close()
    registry.shutdown()
  })

  it("allows only one concurrent restart of a conversation", async () => {
    const { client, registry, calls, close } = await buildHarness()
    const prev = registry.spawnAgent({
      workspaceSlug: "default", cwd: process.cwd(), agentSession: fakeAgentSession("hermes"), adapterSlug: "hermes",
    })
    registry.kill(prev.id)
    const restart = () => client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    const results = await Promise.all([restart(), restart()])
    expect(results.some(r => !r.isError)).toBe(true)
    expect(calls).toHaveLength(1)
    await close()
    registry.shutdown()
  })

  it("agent/ACP: resumes via the adapter's own session id for an adapter with no native strategy", async () => {
    const { client, registry, calls, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.resumeVia).toBe("resumed via ACP")
    expect(desc.kind).toBe("agent-cli")
    expect(desc.adapterSlug).toBe("mock-adapter")

    expect(calls).toHaveLength(1)
    expect(calls[0]?.resumeSessionId).toBe(prev.adapterSessionId)

    await close()
    registry.shutdown()
  })

  it("carries labelAddressing forward onto the restarted session's new id", async () => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.setOperatorLabel(prev.id, "bass")
    registry.setLabelAddressing(prev.id, "open")
    registry.kill(prev.id)

    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)
    expect(registry.get(desc.id as string)?.operatorLabel).toBe("bass")
    expect(registry.get(desc.id as string)?.labelAddressing).toBe("open")

    await close()
    registry.shutdown()
  })

  it("carries allowPromptFrom forward onto the restarted session's new id", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.setPromptPolicy(prev.id, ["sess_peer", "label:orchestrator-brain-persistent"])
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(registry.get(desc.id as string)?.allowPromptFrom).toEqual([
      "sess_peer",
      "label:orchestrator-brain-persistent",
    ])

    await close()
    registry.shutdown()
  })

  it("carries operator and operatorDigest forward onto the restarted session's new id (AIP-46 operator binding, rule 5)", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      operator: "operator:cto",
      operatorDigest: "sha256:aaa",
    })
    expect(registry.get(prev.id)).toMatchObject({ operator: "operator:cto", operatorDigest: "sha256:aaa" })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(registry.get(desc.id as string)).toMatchObject({
      operator: "operator:cto",
      operatorDigest: "sha256:aaa",
    })

    await close()
    registry.shutdown()
  })

  it.each([[true], [false], [undefined]])("a restart copies the proof flag of the row it replaces (%s), never making it true", async flag => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      operator: "operator:cto",
      ...(flag === undefined ? {} : { operatorProved: flag }),
    })
    registry.kill(prev.id)
    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    expect(registry.get(toolJson(result).id as string)?.operatorProved).toBe(flag)
    await close()
    registry.shutdown()
  })

  it("carries exposedToolOptIn forward onto the restarted session's new id", async () => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      exposedToolOptIn: ["crm_leads_upsert"],
    } as never)
    expect(registry.get(prev.id)).toMatchObject({ exposedToolOptIn: ["crm_leads_upsert"] })
    registry.kill(prev.id)
    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    expect(registry.get(toolJson(result).id as string)).toMatchObject({ exposedToolOptIn: ["crm_leads_upsert"] })
    await close()
    registry.shutdown()
  })

  it("carries the AGENT.md identity meta forward, and serves it to the gateway while the restarted driver starts", async () => {
    const identity = {
      agentId: "emploi",
      agentManifestPath: "/apps/pyg/.agents/emploi/AGENT.md",
      agentRoleHash: "efe6c93790b32ebd",
      agentToolsHash: "e3b0c44298fc1c14",
      agentDelegatesTo: "scout",
    }
    let duringStart: { registered: boolean; ctx: SpawningCallerContext | undefined } | undefined
    const harness = await buildHarness({
      onStart: sessOpts => {
        const id = /sess_[0-9a-z]+/.exec(sessOpts.configDir ?? "")?.[0]
        if (id) duringStart = { registered: harness.registry.get(id) !== undefined, ctx: spawningCallerContext(id) }
      },
    })
    const { client, registry, close } = harness
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      exposedToolOptIn: ["bureau_click"],
      meta: { ...identity, role: "supervisor" },
    } as never)
    registry.kill(prev.id)
    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    const nextId = toolJson(result).id as string
    expect(registry.get(nextId)?.meta).toMatchObject(identity)
    expect(duringStart?.registered).toBe(false)
    expect(duringStart?.ctx?.meta).toMatchObject(identity)
    expect(duringStart?.ctx?.exposedToolOptIn).toEqual(["bureau_click"])
    expect(spawningCallerContext(nextId)).toBeUndefined()
    await close()
    registry.shutdown()
  })

  it("carries toolDenyGrants forward onto the restarted session's new id, and adds none when the source had none", async () => {
    const { client, registry, close } = await buildHarness()
    const grants = [
      { principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/cron_create" }] },
    ]

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      toolDenyGrants: grants,
    } as never)
    expect(registry.get(prev.id)).toMatchObject({ toolDenyGrants: grants })
    registry.kill(prev.id)
    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    expect(registry.get(toolJson(result).id as string)).toMatchObject({ toolDenyGrants: grants })

    const bare = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.kill(bare.id)
    const bareResult = await client.callTool({ name: "session_restart", arguments: { idOrName: bare.id } })
    expect(bareResult.isError).toBeFalsy()
    expect(registry.get(toolJson(bareResult).id as string)?.toolDenyGrants).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("carries toolRestrictions onto the restarted session's new id, stages them while it starts, and adds none when the source had none", async () => {
    const restrictions = { denyTools: ["agent_start", "agent_prompt"], allowTools: ["file_read"] }
    let duringStart: SpawningCallerContext | undefined
    const harness = await buildHarness({
      onStart: sessOpts => {
        const id = /sess_[0-9a-z]+/.exec(sessOpts.configDir ?? "")?.[0]
        if (id) duringStart ??= spawningCallerContext(id)
      },
    })
    const { client, registry, close } = harness
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      toolRestrictions: restrictions,
    } as never)
    registry.kill(prev.id)
    const result = await client.callTool({ name: "session_restart", arguments: { idOrName: prev.id } })
    expect(result.isError).toBeFalsy()
    expect(registry.get(toolJson(result).id as string)?.toolRestrictions).toEqual(restrictions)
    expect(duringStart?.toolRestrictions).toEqual(restrictions)

    const bare = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.kill(bare.id)
    const bareResult = await client.callTool({ name: "session_restart", arguments: { idOrName: bare.id } })
    expect(registry.get(toolJson(bareResult).id as string)?.toolRestrictions).toBeUndefined()
    await close()
    registry.shutdown()
  })

  it("carries origin, parent, and depth forward onto the restarted descriptor (#session-visibility)", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      origin: "cowork",
      parentSessionId: "sess_parent",
      depth: 2,
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    // The regression this WP fixes: a restart used to reset lineage to a bare
    // root. It must keep the logical session's source trace.
    expect(desc.id).not.toBe(prev.id)
    expect(desc.origin).toBe("cowork")
    expect(desc.parentSessionId).toBe("sess_parent")
    expect(desc.depth).toBe(2)

    await close()
    registry.shutdown()
  })

  it("agent/ACP: retries as a fresh spawn when the adapter rejects the resume id as not found", async () => {
    const { client, registry, calls, close } = await buildHarness({ rejectResumeOnce: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.resumeFallback).toBe(true)
    expect(desc.resumeVia).toBe("")

    // First call attempted the resume id and was rejected; second call
    // (the actual spawn that succeeded) carried no resumeSessionId.
    expect(calls).toHaveLength(2)
    expect(calls[0]?.resumeSessionId).toBe(prev.adapterSessionId)
    expect(calls[1]?.resumeSessionId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("agent/ACP: retries as a fresh spawn when the adapter takes its connection down mid-resume", async () => {
    // Regression for the restart half of the transport-liveness bug: a
    // wrapper that dies during `session/load` rejects with "ACP connection
    // closed", which matches nothing in `RESUME_ID_REJECTED_RE`. That left
    // `session_restart` throwing that bare message back at the operator with
    // no session at all — the observed failure on `sess_950d1251`. The
    // stored conversation is just as unrecoverable as a rejected id, so it
    // must degrade to the same flagged fresh spawn.
    const { client, registry, calls, close } = await buildHarness({
      closeConnectionOnResumeOnce: true,
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.resumeFallback).toBe(true)
    expect(desc.id).not.toBe(prev.id)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.resumeSessionId).toBe(prev.adapterSessionId)
    expect(calls[1]?.resumeSessionId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  // ── resume-honesty fix ──────────────────────────────────────────────
  //
  // An adapter that declares `resumable: false` (hermes, mastra-agent, …)
  // cannot rehydrate a prior conversation from `adapterSessionId` at all.
  // Before this fix, `session_restart` would still pass it as
  // `resumeSessionId` and label the result "resumed via ACP" — a silent
  // lie (the session comes back blank). The restart must now degrade to a
  // CLEARLY-FLAGGED fresh spawn: no `resumeSessionId` ever attempted,
  // `resumeFallback: true`, and an honest `resumeVia` — never "resumed via
  // ACP".
  it("agent/ACP: resumable:false degrades to a flagged fresh spawn — never a phantom resumeSessionId, never 'resumed via ACP'", async () => {
    const { client, registry, calls, close } = await buildHarness({ resumable: false })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
      resumable: false,
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.resumeFallback).toBe(true)
    expect(desc.resumeVia).toBe("fresh — resume not supported by hermes")
    expect(desc.resumeVia).not.toBe("resumed via ACP")
    expect(desc.resumable).toBe(false)

    // Never even attempted resumeSessionId — the capability gate ruled it
    // out up front, no rejection round-trip needed.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.resumeSessionId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("restarts a still-alive session the same way as a dead one (no liveness gate) — and closes the superseded OLD row cleanly", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    expect(registry.get(prev.id)?.status).toBe("running")

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    // Regression (2026-10): restarting an ALIVE session used to mint a new
    // id and leave the OLD one running forever — two live processes on the
    // same conversation. The old row must be closed cleanly instead: a
    // DELIBERATE end reason ("restarted"), never "crashed"/"error", so its
    // own crash-handling opt-ins (notifyParentOnCrash, restartPolicy) never
    // misfire for a restart that was never a crash.
    const old = registry.get(prev.id)
    expect(old?.status).toBe("killed")
    expect(old?.endedReason).toBe("restarted")
    expect(old?.continuedTo).toBe(desc.id)

    await close()
    registry.shutdown()
  })

  it("restarting an already-dead session stays a no-op on the dead row's own endedReason", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.kill(prev.id, undefined, "operator-stopped")
    expect(registry.get(prev.id)?.endedReason).toBe("operator-stopped")

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()

    // Closing the superseded row is a no-op for an already-terminal one —
    // its original endedReason is never clobbered with "restarted".
    expect(registry.get(prev.id)?.status).toBe("killed")
    expect(registry.get(prev.id)?.endedReason).toBe("operator-stopped")

    await close()
    registry.shutdown()
  })

  it("restarts an already-dead (killed) session, producing a fresh id", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.kill(prev.id)
    expect(registry.get(prev.id)?.status).toBe("killed")

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.status).toBe("running")
    // The dead descriptor stays in history, untouched.
    expect(registry.get(prev.id)?.status).toBe("killed")

    await close()
    registry.shutdown()
  })

  it("returns an error for a generic command session — restart is unsupported", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      cwd: process.cwd(),
      argv: ["true"],
    })

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBe(true)
    const body = toolJson(result)
    // Typed refusal: a stable code, and the strategy's own sentence as both
    // the human reason and the detail (a 400 — the request can't be served).
    expect(body.status).toBe(400)
    const typed = body.error as { code?: string; message?: string; reason?: string }
    expect(typed.code).toBe("unsupported_strategy")
    expect(typed.message).toMatch(/generic command session/)
    expect(typed.reason).toMatch(/generic command session/)

    await close()
    registry.shutdown()
  })

  it("returns an error when the session id/name is unknown", async () => {
    const { client, close } = await buildHarness()

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: "sess_does_not_exist" },
    })
    expect(result.isError).toBe(true)
    const body = toolJson(result)
    expect(String(body.error)).toMatch(/no session/)

    await close()
  })
})

/**
 * `resumedFrom`/`resumeVia` used to exist only on the restart RESULT's JSON
 * (grafted on in session-tools.ts), never on the STORED descriptor — so the
 * link vanished the moment a caller re-read the session via `session_list`/
 * `session_get` instead of holding onto the original restart response. These
 * tests drive the fix: the fields must be on the registry's own descriptor,
 * not just this call's JSON, and must survive a save/reload cycle (real
 * `persistPath`, not `persist: false`) the same way every other descriptor
 * field does.
 */
describe("session_restart — resumedFrom/resumeVia persist on the stored descriptor", () => {
  let tmp: string
  let persistPath: string

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  })

  it("agent/ACP restart: the NEW session's registry-held descriptor (not just the tool's JSON) carries resumedFrom/resumeVia", async () => {
    tmp = mkdtempSync(join(tmpdir(), "session-restart-persist-"))
    persistPath = join(tmp, "sessions.json")
    const { client, registry, close } = await buildHarness({}, persistPath)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)
    const newId = String(desc.id)

    // The descriptor the REGISTRY holds for the new id — not the tool
    // response — is what a later session_list/session_get poll reads.
    const stored = registry.get(newId)
    expect(stored?.resumedFrom).toBe(prev.id)
    expect(stored?.resumeVia).toBe("resumed via ACP")
    // The revival is a NEW id for the same conversation: `continuedFrom` /
    // `continuedTo` are what session_list / session_tree group by.
    expect(stored?.continuedFrom).toBe(prev.id)
    expect(registry.get(prev.id)?.continuedTo).toBe(newId)
    const listed = JSON.parse(
      (
        (await client.callTool({ name: "session_list", arguments: {} })).content as Array<{
          text: string
        }>
      )[0]!.text,
    ) as { sessions: Array<{ id: string; continuedFrom?: string }> }
    expect(listed.sessions.find(r => r.id === newId)?.continuedFrom).toBe(prev.id)

    await close()
    registry.shutdown()
  })

  it("pty-native restart: the stored descriptor carries resumedFrom/resumeVia too", async () => {
    tmp = mkdtempSync(join(tmpdir(), "session-restart-persist-pty-"))
    persistPath = join(tmp, "sessions.json")
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true }, persistPath)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)
    const newId = String(desc.id)

    const stored = registry.get(newId)
    expect(stored?.resumedFrom).toBe(prev.id)
    expect(stored?.resumeVia).toBe("resumed via claude --resume")
    expect(stored?.continuedFrom).toBe(prev.id)
    expect(registry.get(prev.id)?.continuedTo).toBe(newId)

    await close()
    registry.shutdown()
  })

  it("survives a daemon restart: reloading sessions.json from a fresh registry still shows resumedFrom/resumeVia", async () => {
    tmp = mkdtempSync(join(tmpdir(), "session-restart-persist-reload-"))
    persistPath = join(tmp, "sessions.json")
    const { client, registry, close } = await buildHarness({}, persistPath)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    const newId = String(toolJson(result).id)

    await close()
    // Flush + tear down this registry, then boot a brand-new one against
    // the same file — the same thing a daemon restart does.
    registry.shutdown()

    const raw = JSON.parse(readFileSync(persistPath, "utf8"))
    const persistedRow = raw.sessions.find((s: { id: string }) => s.id === newId)
    expect(persistedRow?.resumedFrom).toBe(prev.id)
    expect(persistedRow?.resumeVia).toBe("resumed via ACP")

    const reloaded = createSessionsRegistry({ persistPath })
    const afterReload = reloaded.get(newId)
    expect(afterReload?.resumedFrom).toBe(prev.id)
    expect(afterReload?.resumeVia).toBe("resumed via ACP")
    reloaded.shutdown()
  })
})

/**
 * Regression for the cross-session resume bug: restarting a killed
 * claude-code agent-cli session whose ring buffer was empty (so the
 * output sniffer never captured `claudeResumeId`) used to run the
 * fs-probe's mtime-latest fallback, which — when another, unrelated
 * claude session was active in the SAME cwd — resolved to THAT sibling's
 * transcript and silently resumed the wrong conversation.
 *
 * The fix binds the fs-probe to the dead session's own `adapterSessionId`
 * (== its on-disk `.jsonl` uuid for claude-code). These tests drive the
 * whole `session_restart` MCP tool against a fake HOME containing both
 * the dead session's transcript and a newer sibling's, and assert we
 * resume the former, never the latter.
 */
describe("session_restart — cross-session resume safety (regression)", () => {
  let fakeHome: string
  let originalHome: string | undefined

  afterEach(() => {
    if (fakeHome) rmSync(fakeHome, { recursive: true, force: true })
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  })

  /** Fake `~/.claude/projects/<encoded-cwd>/` under a throwaway HOME. */
  function setupClaudeStore(cwd: string): string {
    originalHome = process.env.HOME
    fakeHome = mkdtempSync(join(tmpdir(), "session-restart-regression-"))
    process.env.HOME = fakeHome
    const dir = join(fakeHome, ".claude", "projects", cwd.replace(/\//g, "-"))
    mkdirSync(dir, { recursive: true })
    return dir
  }

  function writeTranscript(dir: string, uuid: string, mtime: Date): void {
    const path = join(dir, `${uuid}.jsonl`)
    writeFileSync(path, "")
    utimesSync(path, mtime, mtime)
  }

  it("resumes the dead session's OWN transcript, not a newer sibling sharing the cwd", async () => {
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true })
    const cwd = "/fake/shared-proj"
    const dir = setupClaudeStore(cwd)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd,
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    const ownId = prev.adapterSessionId
    expect(ownId).toBeTruthy()
    // Dead session's own transcript is OLDER than the sibling's.
    writeTranscript(dir, ownId!, new Date("2026-05-13T10:00:00Z"))
    const siblingId = "8f536161-b989-4fa3-baf5-5c37d871d6ec"
    writeTranscript(dir, siblingId, new Date("2026-05-13T12:00:00Z"))

    registry.kill(prev.id)
    // Precondition: sniffer never captured a resume id (empty ring buffer).
    expect(prev.resumeMetadata?.claudeResumeId).toBeUndefined()

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    // The fix: resume binds to the dead session's own id, even though the
    // sibling's transcript is the most-recently modified file in the cwd.
    // The transcript exists on disk, so the resume rides the absolute-path
    // form (works from any directory, no project-slug re-derivation).
    expect(desc.argv).toEqual(["claude", "--resume", join(dir, `${ownId}.jsonl`)])
    expect(JSON.stringify(desc.argv)).not.toContain(siblingId)

    await close()
    registry.shutdown()
  })

  it("falls back to ACP resume against the real id — never a sibling — when the dead session's transcript is gone", async () => {
    const { client, registry, calls, close } = await buildHarness()
    const cwd = "/fake/shared-proj-2"
    const dir = setupClaudeStore(cwd)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd,
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
    })
    const ownId = prev.adapterSessionId
    // Only a newer, unrelated sibling exists on disk — the dead session's
    // own transcript was never persisted / already cleaned up. Date it in
    // the future so it clears the fs-probe's `startedAt` mtime filter:
    // without the fix, mtime-latest would resume THIS sibling (pty-native).
    const siblingId = "8f536161-b989-4fa3-baf5-5c37d871d6ec"
    writeTranscript(dir, siblingId, new Date("2099-01-01T00:00:00Z"))

    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    // No pty-native resume (own transcript absent) → ACP-level resume via
    // the real adapterSessionId. Crucially, the sibling's id never leaks
    // into either the argv or the ACP resume call.
    expect(desc.kind).toBe("agent-cli")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.resumeSessionId).toBe(ownId)
    expect(calls[0]?.resumeSessionId).not.toBe(siblingId)

    await close()
    registry.shutdown()
  })

  it("restart-with-override forces the agent path and lands each axis on the fresh descriptor (step 6)", async () => {
    // A claude-code session that WOULD normally restart pty-native
    // (`claude --resume`) — but an override must take the agent path so the
    // axes actually apply.
    const { client, registry, calls, close } = await buildHarness({
      routeSelection: "free",
    })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: {
        idOrName: prev.id,
        model: "claude-opus-4-8",
        effort: "high",
        posture: "plan",
        route: { gateway: "moonshot" },
        contextProfile: "lean",
      },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    // Agent path (not the pty-native `claude --resume`).
    expect(desc.kind).toBe("agent-cli")
    expect(calls).toHaveLength(1)
    expect(desc.model).toBe("claude-opus-4-8")
    expect(desc.effort).toBe("high")
    expect(desc.posture).toBe("plan")
    expect(desc.route).toEqual({ gateway: "moonshot" })
    expect(desc.contextProfile).toBe("lean")
    expect(desc.routeSelection).toBe("free")
    expect(calls[0]).toMatchObject({ posture: "plan", contextProfile: "lean" })

    await close()
    registry.shutdown()
  })

  it("carries the resolved context policy across an agent restart", async () => {
    const { client, registry, close } = await buildHarness()
    const contextContinuity = resolveContextContinuityPolicy(
      undefined, undefined, undefined,
      { mode: "auto", autoCompactAtTokens: 90000 },
    )
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      contextContinuity,
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const restarted = toolJson(result) as { contextContinuity?: { autoCompactAtTokens?: number } }
    expect(restarted.contextContinuity?.autoCompactAtTokens).toBe(90000)

    await close()
    registry.shutdown()
  })

  it("an unknown access-profile override is rejected as a 400 (SPEC Rx/Ry surface)", async () => {
    const { client, registry, calls, close } = await buildHarness()
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
    })
    registry.kill(prev.id)
    const before = registry.list().length

    const result = await client.callTool({
      name: "session_restart",
      arguments: {
        idOrName: prev.id,
        access: { profileRef: "definitely-not-a-real-profile-xyz-9001" },
      },
    })
    expect(result.isError).toBe(true)
    const err = toolJson(result)
    expect(err.status).toBe(400)
    // A rejected override carries the typed restart payload: a stable code
    // plus the human sentence, instead of a bare error string.
    const typed = err.error as { code?: string; reason?: string }
    expect(typed.code).toBe("override_invalid")
    expect(typed.reason).toMatch(/isn't valid for this session/)
    // No new session spawned — rejected before startSession.
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(before)

    await close()
    registry.shutdown()
  })

  it("restart-with-override on a non-agent (PTY) session is a 400", async () => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnPty({
      argv: ["bash"],
      cwd: process.cwd(),
      workspaceSlug: "default",
      cols: 80,
      rows: 24,
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, effort: "high" },
    })
    expect(result.isError).toBe(true)
    const err = toolJson(result)
    expect(err.status).toBe(400)
    // Same typed payload as the access-profile rejection above — one
    // vocabulary for every rejected override, not a per-guard spelling.
    const typed = err.error as { code?: string; message?: string }
    expect(typed.code).toBe("override_invalid")
    expect(typed.message).toMatch(/only applies to agent-cli sessions/)

    await close()
    registry.shutdown()
  })

  it("a PTY restart hands the slug over even while the predecessor is still alive", async () => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnPty({
      argv: ["bash"],
      cwd: process.cwd(),
      workspaceSlug: "default",
      cols: 80,
      rows: 24,
      name: "dev-shell",
    })
    // Not killed: the PTY restart never stops the row it replaces, so a rule
    // that only frees DEAD holders would have minted `dev-shell-2`.
    expect(registry.get(prev.id)!.status).toBe("running")

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    const desc = toolJson(result)

    expect(desc.slug).toBe("dev-shell")
    expect(registry.get(prev.id)!.slug).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("preserves the addressable slug across a plain PTY restart (the --name handle survives)", async () => {
    const { client, registry, close } = await buildHarness()
    const prev = registry.spawnPty({
      argv: ["bash"],
      cwd: process.cwd(),
      workspaceSlug: "default",
      cols: 80,
      rows: 24,
      name: "dev-shell",
    })
    expect(prev.slug).toBe("dev-shell")
    expect(prev.name).toBeUndefined() // post-slug rows never write `name`
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    const desc = toolJson(result)
    // Regression: forwarding only the now-dead `name` re-minted the slug from
    // label/conversationSlug/"terminal" and silently dropped `dev-shell`. The
    // restart must carry `getSlug(prev)` instead.
    expect(desc.slug).toBe("dev-shell")
    expect(desc.name).toBeUndefined()

    await close()
    registry.shutdown()
  })
})

/**
 * Root-cause regression: a `pty-native` restart used to spawn
 * `claude --resume <id>` with NO env override at all, so the resumed PTY
 * inherited the daemon's ambient (or no) `CLAUDE_CONFIG_DIR` instead of the
 * dead session's own isolated config dir — the dir the transcript for
 * `<id>` actually lives under since #824. The provider then can't find its
 * own conversation and exits immediately with "No conversation found ...",
 * before the restarted session's first turn — silently, because a normal
 * PTY exit never used to set `lastError` either (see sessions.test.ts's
 * "abnormal-exit observability" tests for that half of the fix).
 *
 * These tests drive the fix: `session_restart`'s pty-native branch must
 * thread `{ CLAUDE_CONFIG_DIR: <adapterConfigDir> }` into the resumed PTY's
 * env, and a LATER `pty-plain` restart of that same (now bare-PTY) session
 * must keep replaying the same env rather than silently losing it.
 */
describe("session_restart — pty-native/pty-plain env threading (CLAUDE_CONFIG_DIR)", () => {
  // `spawnPty` always merges `process.env` underneath the caller's `env`
  // override (node-pty forwards the daemon's own env by default) — an
  // ambient `CLAUDE_CONFIG_DIR` in the process running THIS test suite
  // (e.g. a Claude Code session testing its own isolation) would otherwise
  // leak in and mask the "no override" assertion below.
  let prevAmbientConfigDir: string | undefined

  beforeEach(() => {
    prevAmbientConfigDir = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR
  })

  afterEach(() => {
    if (prevAmbientConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevAmbientConfigDir
  })

  it("pty-native: threads CLAUDE_CONFIG_DIR from the dead session's adapterConfigDir into the resumed PTY's env", async () => {
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true },
      undefined,
      factory,
    )

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
      adapterConfigDir: "/fake/agentproto/adapter-config/sess_16c43292",
    })
    prev.resumeMetadata = { claudeResumeId: "c643a525-5d7a-4a45-a9a0-666215eb6e77" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)
    expect(desc.kind).toBe("terminal")

    expect(ptyCalls).toHaveLength(1)
    expect(ptyCalls[0]?.argv).toEqual([
      "claude",
      "--resume",
      "c643a525-5d7a-4a45-a9a0-666215eb6e77",
    ])
    expect(ptyCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBe(
      "/fake/agentproto/adapter-config/sess_16c43292",
    )

    await close()
    registry.shutdown()
  })

  it("pty-native: resumes via the ABSOLUTE transcript path when the jsonl exists under the isolated config dir — and still threads CLAUDE_CONFIG_DIR", async () => {
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true },
      undefined,
      factory,
    )

    const configDir = mkdtempSync(join(tmpdir(), "session-restart-configdir-"))
    const resumeId = "c643a525-5d7a-4a45-a9a0-666215eb6e77"
    const projectDir = claudeCodeProjectDir(process.cwd(), configDir)
    mkdirSync(projectDir, { recursive: true })
    const transcript = join(projectDir, `${resumeId}.jsonl`)
    writeFileSync(transcript, "")

    try {
      const prev = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession("claude"),
        adapterSlug: "claude-code",
        nativeTerminalResume: true,
        adapterConfigDir: configDir,
      })
      prev.resumeMetadata = { claudeResumeId: resumeId }
      registry.kill(prev.id)

      const result = await client.callTool({
        name: "session_restart",
        arguments: { idOrName: prev.id, preferNativeTerminal: true },
      })
      expect(result.isError).toBeFalsy()

      expect(ptyCalls).toHaveLength(1)
      expect(ptyCalls[0]?.argv).toEqual(["claude", "--resume", transcript])
      // The path form removes the slug dependency, but settings/credentials
      // still live under the isolated store — the env stays threaded.
      expect(ptyCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBe(configDir)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }

    await close()
    registry.shutdown()
  })

  it("pty-native: a hermes session resumes in its private HERMES_HOME, one older than private homes in the global one", async () => {
    vi.stubEnv("HERMES_HOME", "/ambient")
    vi.stubEnv("HERMES_RUNTIME_DIR", undefined)
    const root = realpathSync(mkdtempSync(join(tmpdir(), "session-restart-hermes-")))
    const own = join(root, "own")
    const old = join(root, "old")
    mkdirSync(own)
    mkdirSync(old)
    writeFileSync(join(own, ".agentproto-hermes-home.json"), "{}")
    const tools = join(root, "tools")
    mkdirSync(tools)
    writeFileSync(join(tools, "facts.json"), "{}")
    symlinkSync(tools, join(own, "tools"))
    try {
      for (const [configDir, expected, store] of [
        [own, own, tools],
        [old, "/ambient", undefined],
      ]) {
        const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
        const { client, registry, close } = await buildHarness({ nativeTerminalResume: true }, undefined, factory)
        const prev = registry.spawnAgent({
          workspaceSlug: "default",
          cwd: process.cwd(),
          agentSession: fakeAgentSession("hermes"),
          adapterSlug: "hermes",
          nativeTerminalResume: true,
          adapterConfigDir: configDir!,
        })
        prev.resumeMetadata = { hermesResumeId: "h-1" }
        registry.kill(prev.id)
        const result = await client.callTool({
          name: "session_restart",
          arguments: { idOrName: prev.id, preferNativeTerminal: true },
        })
        expect(result.isError).toBeFalsy()
        expect(ptyCalls[0]?.argv).toEqual(["hermes", "--resume", "h-1", "--tui"])
        expect(ptyCalls[0]?.env?.HERMES_HOME).toBe(expected)
        expect(ptyCalls[0]?.env?.HERMES_RUNTIME_DIR).toBe(store)
        await close()
        registry.shutdown()
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("pty-native: no adapterConfigDir on the descriptor → no CLAUDE_CONFIG_DIR override (legacy row, unchanged behaviour)", async () => {
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true },
      undefined,
      factory,
    )

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()

    expect(ptyCalls).toHaveLength(1)
    expect(ptyCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("restart-of-a-restart keeps the SAME env the first pty-native hop recorded (the restarted PTY is now a conversation terminal carrying its own identity)", async () => {
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true },
      undefined,
      factory,
    )

    const original = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
      adapterConfigDir: "/fake/agentproto/adapter-config/sess_16c43292",
    })
    original.resumeMetadata = { claudeResumeId: "c643a525-5d7a-4a45-a9a0-666215eb6e77" }
    registry.kill(original.id)

    // First hop: agent-cli -> pty-native (opted in — this ACP-origin session
    // would otherwise default to ACP-level resume, see the origin-gate
    // describe block below). Confirms env was threaded (same as the test
    // above) and gives us the resulting bare-PTY descriptor.
    const firstRestart = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: original.id, preferNativeTerminal: true },
    })
    const firstDesc = toolJson(firstRestart)
    expect(ptyCalls).toHaveLength(1)
    expect(ptyCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBe(
      "/fake/agentproto/adapter-config/sess_16c43292",
    )
    // The PTY row from the first hop is a CONVERSATION TERMINAL now: spawnPty
    // classifies the `claude --resume <id>` argv, stamps the adapter identity,
    // seeds the resume id from the argv, and records the threaded
    // CLAUDE_CONFIG_DIR as adapterConfigDir — so a second restart rides
    // pty-native with the SAME isolated store instead of degrading to a
    // blind pty-plain replay.
    expect(firstDesc.adapterSlug).toBe("claude-code")
    expect(firstDesc.adapterConfigDir).toBe("/fake/agentproto/adapter-config/sess_16c43292")
    expect(firstDesc.adapterSessionId).toBe("c643a525-5d7a-4a45-a9a0-666215eb6e77")
    registry.kill(String(firstDesc.id))

    // Second hop: restart of the restarted PTY row. Without the env
    // carry-forward, this silently dropped CLAUDE_CONFIG_DIR and repeated
    // the exact same "No conversation found" failure forever.
    const secondRestart = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: String(firstDesc.id) },
    })
    expect(secondRestart.isError).toBeFalsy()
    expect(ptyCalls).toHaveLength(2)
    expect(ptyCalls[1]?.argv).toEqual([
      "claude",
      "--resume",
      "c643a525-5d7a-4a45-a9a0-666215eb6e77",
    ])
    expect(ptyCalls[1]?.env?.CLAUDE_CONFIG_DIR).toBe(
      "/fake/agentproto/adapter-config/sess_16c43292",
    )

    await close()
    registry.shutdown()
  })
})

/**
 * Root-cause regression: a `pty-native` restart spawns `claude --resume <id>`
 * through `registry.spawnPty`, which merges the daemon's OWN `process.env`
 * underneath the caller's override (unlike the "agent"/ACP restart branch,
 * which re-resolves billing-auth via `resolveResumeAuth` before ever calling
 * `startSession`). Before this fix the pty-native branch never called
 * `resolveResumeAuth` at all, so the resumed PTY: (a) never received the
 * session's own resolved credential (e.g. `CLAUDE_CODE_OAUTH_TOKEN`), and
 * (b) inherited whatever conflicting credential (e.g. an ambient
 * `ANTHROPIC_API_KEY`) happened to be in the daemon's own environment — the
 * same ambient-credential leak #824/#490 already closed for the ACP/agent
 * restart paths, reopened here for the native-terminal one. Concretely, an
 * ambient `ANTHROPIC_API_KEY` the session's isolated `CLAUDE_CONFIG_DIR` has
 * never seen trips claude-code's own "detected a custom API key" prompt,
 * which blocks the PTY forever with no one attached to answer it.
 */
describe("session_restart — pty-native billing-auth re-resolution", () => {
  const CLAUDE_CODE_AUTH_DESC: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    authSubscription: {
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
      unsetEnvAdd: ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BASE_URL"],
    },
  }

  let prevAmbientApiKey: string | undefined

  beforeEach(() => {
    prevAmbientApiKey = process.env.ANTHROPIC_API_KEY
  })

  afterEach(() => {
    if (prevAmbientApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevAmbientApiKey
  })

  it("threads the re-resolved subscription credential (CLAUDE_CODE_OAUTH_TOKEN) into the resumed PTY's env", async () => {
    delete process.env.ANTHROPIC_API_KEY
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true, authDescriptor: CLAUDE_CODE_AUTH_DESC },
      undefined,
      factory,
      async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-freshtoken9999" } } },
      }),
    )

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
      auth: {
        mode: "subscription",
        fingerprint: "subscription · sk-ant-oat…OLD1",
        provider: "anthropic",
        credentialSource: "explicit-config",
        setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      },
    })
    prev.resumeMetadata = { claudeResumeId: "c643a525-5d7a-4a45-a9a0-666215eb6e77" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()

    expect(ptyCalls).toHaveLength(1)
    expect(ptyCalls[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-freshtoken9999")

    await close()
    registry.shutdown()
  })

  it("scrubs a conflicting ambient ANTHROPIC_API_KEY from the resumed PTY's env (money-safety, mirrors #824/#490)", async () => {
    // Simulates the daemon's own process having an unrelated ANTHROPIC_API_KEY
    // set (e.g. for some other adapter's use) — `spawnPty` otherwise forwards
    // the daemon's full `process.env` verbatim into the resumed PTY.
    process.env.ANTHROPIC_API_KEY = "sk-ant-leaked-ambient-key"
    const { factory, calls: ptyCalls } = makeRecordingPtyFactory()
    const { client, registry, close } = await buildHarness(
      { nativeTerminalResume: true, authDescriptor: CLAUDE_CODE_AUTH_DESC },
      undefined,
      factory,
      async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-freshtoken9999" } } },
      }),
    )

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
      auth: {
        mode: "subscription",
        fingerprint: "subscription · sk-ant-oat…OLD1",
        provider: "anthropic",
        credentialSource: "explicit-config",
        setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      },
    })
    prev.resumeMetadata = { claudeResumeId: "c643a525-5d7a-4a45-a9a0-666215eb6e77" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()

    expect(ptyCalls).toHaveLength(1)
    // The ambient leak this fix closes: without it, `ANTHROPIC_API_KEY`
    // would still be sitting in the resumed PTY's env (inherited from
    // process.env), triggering claude-code's "detected a custom API key"
    // interactive prompt with no one attached to answer it.
    expect(ptyCalls[0]?.env?.ANTHROPIC_API_KEY).toBeUndefined()
    expect(ptyCalls[0]?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-freshtoken9999")

    await close()
    registry.shutdown()
  })
})

/**
 * The split-warning fix: when a caller EXPLICITLY asked for a native
 * terminal (`preferNativeTerminal: true`) and the restart still landed on
 * ACP resume, the response names the actual blocker via
 * `nativeResumeDecline` — instead of clients blaming "the transcript could
 * not be recovered" for every fallback. Plain restarts (no opt-in) carry no
 * such field: their output shape is unchanged.
 */
describe("session_restart — native-resume decline diagnostics", () => {
  it("opt-in + id but missing transcript → transcript-not-found, naming the probed directory", async () => {
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true })
    const configDir = mkdtempSync(join(tmpdir(), "session-restart-decline-"))

    try {
      const prev = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession("claude"),
        adapterSlug: "claude-code",
        nativeTerminalResume: true,
        adapterConfigDir: configDir,
      })
      registry.kill(prev.id)

      const result = await client.callTool({
        name: "session_restart",
        arguments: { idOrName: prev.id, preferNativeTerminal: true },
      })
      expect(result.isError).toBeFalsy()
      const desc = toolJson(result)

      expect(desc.kind).toBe("agent-cli")
      expect(desc.nativeResumeDecline).toEqual({
        reason: "transcript-not-found",
        probedDir: claudeCodeProjectDir(process.cwd(), configDir),
      })
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }

    await close()
    registry.shutdown()
  })

  it("opt-in on a row with no nativeTerminalResume capability → capability-missing", async () => {
    const { client, registry, close } = await buildHarness()

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/fake/decline-capability",
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("agent-cli")
    expect(desc.nativeResumeDecline).toEqual({ reason: "capability-missing" })

    await close()
    registry.shutdown()
  })

  it("opt-in with no conversation id anywhere → no-resume-id (no directory to name)", async () => {
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/fake/decline-no-id",
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    // Session died before the ACP handshake ever produced an id, and the
    // sniffer never fired.
    prev.adapterSessionId = undefined
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, preferNativeTerminal: true },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("agent-cli")
    expect(desc.nativeResumeDecline).toEqual({ reason: "no-resume-id" })

    await close()
    registry.shutdown()
  })

  it("a plain restart (no opt-in) reports NO decline — the origin-gate output shape is unchanged", async () => {
    const { client, registry, close } = await buildHarness({ nativeTerminalResume: true })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/fake/decline-plain",
      agentSession: fakeAgentSession("claude"),
      adapterSlug: "claude-code",
      nativeTerminalResume: true,
    })
    prev.resumeMetadata = { claudeResumeId: "0e483f81-1a44-4bec-9667-b37158450296" }
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.kind).toBe("agent-cli")
    expect(desc.nativeResumeDecline).toBeUndefined()

    await close()
    registry.shutdown()
  })
})

// ── In-place restart (same-id revival) ──────────────────────────────────
// An ended-but-resumable agent-cli row restarts on the SAME id via the
// registry's in-place resume primitive (`triggerResume`) — no new row, no
// continuedFrom/continuedTo chain. The registry's `resumeAgent` hook is
// wired here (every other describe block omits it, so the in-place attempt
// no-ops there and the new-id path is unchanged).

describe("session_restart — in-place restart (same-id revival)", () => {
  function harnessWithResume(
    resumeAgent: AgentSessionResumer,
    resolverOpts: Parameters<typeof makeResolver>[0] = {},
  ) {
    return buildHarness(resolverOpts, undefined, undefined, undefined, resumeAgent)
  }

  it("idle-reaped row → same id, sameId:true, no new row in registry.list()", async () => {
    const resumeCalls: Array<string | undefined> = []
    const { client, registry, close } = await harnessWithResume(async ({ resumeSessionId }) => {
      resumeCalls.push(resumeSessionId)
      return fakeAgentSession("resumed")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    // reapIdle clears the agentSession binding (unlike kill()) and stamps
    // the automatic-teardown reason — the row is lazy-resumable again.
    expect(registry.reapIdle(prev.id)).toBe(true)
    // Captured BEFORE the restart: a successful in-place resume REFRESHES
    // `adapterSessionId` onto the new ACP session id.
    const prevAcpId = prev.adapterSessionId

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).toBe(prev.id)
    expect(desc.sameId).toBe(true)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.resumeVia).toBe("in-place")
    expect(desc.status).toBe("running")
    expect(desc.continuedFrom).toBeUndefined()
    // The in-place revival re-spawned the adapter off the PRIOR row's
    // ACP session id — the same id lazy resume-on-prompt would use.
    expect(resumeCalls).toEqual([prevAcpId])
    // No new row: the registry still holds exactly the one (revived) row.
    expect(registry.list()).toHaveLength(1)
    expect(registry.list()[0]!.id).toBe(prev.id)

    await close()
    registry.shutdown()
  })

  it("daemon-restart row → same id (a boot-reload ghost: killed + daemon-restart, no binding)", async () => {
    const { client, registry, close } = await harnessWithResume(async () => fakeAgentSession("resumed"))

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    // A boot reload reclassifies a was-running row to killed +
    // endedReason:"daemon-restart" and the ghost carries NO binding —
    // markCrashed reproduces the binding-cleared half, the relabel the
    // reason half.
    expect(registry.markCrashed(prev.id)).toBe(true)
    prev.endedReason = "daemon-restart"

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).toBe(prev.id)
    expect(desc.sameId).toBe(true)
    expect(desc.resumeVia).toBe("in-place")
    expect(registry.list()).toHaveLength(1)

    await close()
    registry.shutdown()
  })

  it("crashed row → same id", async () => {
    const { client, registry, close } = await harnessWithResume(async () => fakeAgentSession("resumed"))

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    expect(registry.markCrashed(prev.id)).toBe(true)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).toBe(prev.id)
    expect(desc.sameId).toBe(true)
    expect(desc.resumeVia).toBe("in-place")
    expect(registry.list()).toHaveLength(1)

    await close()
    registry.shutdown()
  })

  it("in-place resume fails (adapter returns null) → falls back to new id with continuedFrom", async () => {
    const { client, registry, calls, close } = await harnessWithResume(async () => null)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("mock-adapter"),
      adapterSlug: "mock-adapter",
    })
    registry.reapIdle(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.continuedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()
    expect(desc.resumeVia).toBe("resumed via ACP")
    // The fallback re-spawned via the adapter's own session id, as today.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.resumeSessionId).toBe(prev.adapterSessionId)
    expect(registry.list()).toHaveLength(2)

    await close()
    registry.shutdown()
  })

  it("in-place resume throws → falls back to new id with continuedFrom", async () => {
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("ACP connection closed")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.reapIdle(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.continuedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("a killed row (stale binding) is NOT falsely revived in place — new-id path unchanged", async () => {
    // kill() closes the session but deliberately KEEPS the binding, so a
    // killed row is not lazy-resumable in the same daemon lifetime. The
    // in-place attempt must not mistake that stale binding for a revival.
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("resumeAgent must not be reached for a stale-binding row")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("override request → new-id path untouched (in-place never attempted)", async () => {
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("resumeAgent must not be reached for an override restart")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.reapIdle(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id, model: "gpt-5" },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()
    expect(desc.model).toBe("gpt-5")

    await close()
    registry.shutdown()
  })

  it("PTY session → new-id path untouched (never in-place resumable)", async () => {
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("resumeAgent must not be reached for a PTY row")
    })

    const prev = registry.spawnPty({
      workspaceSlug: "default",
      cwd: process.cwd(),
      argv: ["bash"],
      cols: 80,
      rows: 24,
    })
    registry.kill(prev.id)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()
    expect(desc.kind).toBe("terminal")
    expect(desc.argv).toEqual(["bash"])

    await close()
    registry.shutdown()
  })

  it("archived row → new-id path untouched (never in-place resumable)", async () => {
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("resumeAgent must not be reached for an archived row")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.reapIdle(prev.id)
    expect(registry.archiveSession(prev.id).archived).toBe(true)

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("still-alive row → new-id path untouched (in-place is for ended rows only)", async () => {
    const { client, registry, close } = await harnessWithResume(async () => {
      throw new Error("resumeAgent must not be reached for a live row")
    })

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()

    await close()
    registry.shutdown()
  })

  it("deliberate end (operator-completed) → still restarted IN PLACE — session_restart is an explicit operator action", async () => {
    // Policy choice (documented in session-restart-core.ts): the
    // never-revive-deliberate-end guard protects the AUTOMATIC paths
    // (sentinel + inbound). session_restart is a human asking for THIS
    // session back, so a deliberate end may still be revived in place when
    // the row is resumable. (The binding-cleared half is simulated via
    // reapIdle + relabel — kill() would leave a stale binding, which the
    // in-place attempt correctly rejects.)
    const { client, registry, close } = await harnessWithResume(async () => fakeAgentSession("resumed"))

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.reapIdle(prev.id)
    prev.endedReason = "operator-completed"

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).toBe(prev.id)
    expect(desc.sameId).toBe(true)
    expect(desc.resumeVia).toBe("in-place")
    expect(registry.list()).toHaveLength(1)

    await close()
    registry.shutdown()
  })

  it("resume-capped row (MAX_RESUME_ATTEMPTS burned) → new-id path untouched", async () => {
    const { client, registry, close } = await harnessWithResume(async () => null)

    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("hermes"),
      adapterSlug: "hermes",
    })
    registry.reapIdle(prev.id)
    // Burn the resume budget the way three failed in-place attempts would.
    prev.resumeAttempts = 3

    const result = await client.callTool({
      name: "session_restart",
      arguments: { idOrName: prev.id },
    })
    expect(result.isError).toBeFalsy()
    const desc = toolJson(result)

    expect(desc.id).not.toBe(prev.id)
    expect(desc.resumedFrom).toBe(prev.id)
    expect(desc.sameId).toBeUndefined()

    await close()
    registry.shutdown()
  })
})
