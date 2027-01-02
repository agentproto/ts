import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createInboundWatcher } from "../messaging/inbound-watcher.js"
import type { McpProxyRegistry } from "../mcp/proxy.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function mcpOk(payload: unknown): { ok: true; result: unknown } {
  return { ok: true, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }
}

function makeRegistry(): SessionsRegistry {
  return {
    spawnAgent: vi.fn(
      (input: { cwd?: string; label?: string }) =>
        ({
          id: "sess_x",
          kind: "agent-cli",
          workspaceSlug: "default",
          command: "mock",
          pid: null,
          status: "running",
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
          label: input.label,
        }) as SessionDescriptor,
    ),
    sendPrompt: vi.fn(async () => {}),
    enqueuePrompt: vi.fn(),
    list: vi.fn(() => []),
    get: vi.fn(),
  } as unknown as SessionsRegistry
}

const resolver: AgentAdapterResolver = vi.fn(async (_slug: string) => ({
  startSession: vi.fn(async () => ({
    sessionId: "adapter_x",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  })),
  commandPreview: "mock-adapter",
})) as unknown as AgentAdapterResolver

/** The prompt the agent receives for one contact's events. */
async function promptFor(
  promptTemplate: string,
  contactRef: string,
  body: string,
): Promise<string> {
  const events = [{ contact_ref: contactRef, timestamp: 500, direction: "inbound", body }]
  const callTool = vi.fn(async () => mcpOk({ events }))
  const registry = makeRegistry()
  const watcher = createInboundWatcher({
    mcpProxy: { callTool } as unknown as McpProxyRegistry,
    registry,
    resolveAgentAdapter: resolver,
    persist: false,
  })
  const d = watcher.start({
    alias: "ap",
    source: "src",
    adapter: "claude-code",
    promptTemplate,
    pollIntervalMs: 100,
  })
  await vi.advanceTimersByTimeAsync(150)
  // The agent is started by what the poll returns, a few promise turns after the timer: wait for that call, not for a fixed amount of fake time.
  await vi.waitFor(() => expect(registry.spawnAgent).toHaveBeenCalled())
  watcher.stop(d.watcherId)
  const call = vi.mocked(registry.spawnAgent).mock.calls[0]![0]!
  return call.initialPrompt as string
}

describe("inbound watcher prompt template", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("makes what the contact wrote plain, and leaves the template as written", async () => {
    const prompt = await promptFor("@rules.md {{contact_ref}} {{messages_json}}", "@who", "see @file")
    expect(prompt).toContain("@rules.md @\u200bwho")
    expect(prompt).toContain("see @\u200bfile")
  })

  it("leaves the template as written when the prompt goes to a bound session", async () => {
    const events = [{ contact_ref: "@who", timestamp: 500, direction: "inbound", body: "see @file" }]
    const enqueuePrompt = vi.fn()
    const watcher = createInboundWatcher({
      mcpProxy: { callTool: vi.fn(async () => mcpOk({ events })) } as unknown as McpProxyRegistry,
      registry: makeRegistry(),
      resolveAgentAdapter: resolver,
      persist: false,
      bindings: {
        get: (alias, source, contactRef) => ({ alias, source, contactRef, sessionId: "sess_1", mode: "route", lastSeenTs: 0 }),
        upsert: vi.fn(),
        remove: vi.fn(),
        list: () => [],
      },
      enqueuePrompt,
      isSessionAlive: () => true,
      restartSession: async id => id,
    })
    const d = watcher.start({
      alias: "ap",
      source: "src",
      adapter: "claude-code",
      mode: "route",
      promptTemplate: "@rules.md {{contact_ref}} {{messages_json}}",
      pollIntervalMs: 100,
    })
    await vi.advanceTimersByTimeAsync(150)
    await vi.waitFor(() => expect(enqueuePrompt).toHaveBeenCalled())
    watcher.stop(d.watcherId)
    const sent = enqueuePrompt.mock.calls[0]![1] as string
    expect(sent).toContain("@rules.md @\u200bwho")
    expect(sent).toContain("see @\u200bfile")
  })

  it("never lets the contact put a command at the head of the prompt", async () => {
    expect(await promptFor("{{contact_ref}}", "/compact", "x")).toBe("\u200b/compact")
  })

  for (const pattern of ["$&", "$$", "$`", "$'"]) {
    it(`prints a message holding {{count}} and ${pattern} as it is`, async () => {
      const body = `see {{count}} and ${pattern} end`
      const prompt = await promptFor("n={{count}} {{messages_json}}", "carol", body)
      expect(prompt.startsWith("n=1 ")).toBe(true)
      const json = JSON.parse(prompt.slice("n=1 ".length)) as Array<{ body: string }>
      expect(json[0]!.body).toBe(body)
    })
  }

  it("does not expand a tag held in contact_ref", async () => {
    const prompt = await promptFor("{{contact_ref}}|{{messages_json}}", "{{messages_json}}", "hi")
    expect(prompt.startsWith("{{messages_json}}|")).toBe(true)
  })

  it("fills a tag used twice and leaves an unknown tag as written", async () => {
    const prompt = await promptFor("{{count}}-{{count}} {{nope}} {{ source }}", "carol", "hi")
    expect(prompt).toBe("1-1 {{nope}} {{ source }}")
  })
})
