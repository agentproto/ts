/**
 * PARENT RELAY: a session running INSIDE a box (E2B / computer) reporting
 * UP to a parent session that lives in the HOST daemon's registry.
 *
 * The design is `docs/lineage-handover.md`, section "Known gap - sessions
 * running INSIDE a box". The slice covered here:
 *
 *  1. HOST: the spawn config carries the relay info: the host mints a
 *     short-lived, single-session-scoped relay token and forwards a REMOTE
 *     parent into the box's own `agent_start` (the box row has no local
 *     `parentSessionId`).
 *  2. BOX: a box-side `message_parent` call is forwarded to the host's relay
 *     endpoint instead of failing with "no recorded parent".
 *  3. HOST: the relay endpoint resolves the recipient FROM THE TOKEN (never
 *     from the payload) and delivers it to the right parent, with the
 *     kind/urgency preserved, through the ordinary `sendMessage` path.
 *  4. NO RELAY: the current clear error is still what a caller sees.
 *
 * Everything is faked: no real box, no real HTTP.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

const hostStarts: Array<Record<string, unknown>> = []
/** Test switch: make the fake box's own `agent_start` fail (the boot
 *  failure path). */
let boxStartFails = false
vi.mock("@agentproto/sandbox", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/sandbox")>()
  const fakeHost: Record<string, unknown> = {
    sandboxId: "sbx_relay_test",
    start: async (args: Record<string, unknown>) => {
      hostStarts.push(args)
      if (boxStartFails) throw new Error("the box refused agent_start")
      return { id: "sess_box_orch", status: "idle", startedAt: "2026-01-01T00:00:00.000Z" }
    },
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 }),
    stop: async () => {},
    close: async () => {},
  }
  return {
    ...actual,
    createSandboxAgentSessionHost: vi.fn(async () => fakeHost),
  }
})
vi.mock("../sandbox/agent-session-proxy.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../sandbox/agent-session-proxy.js")>()
  return {
    ...actual,
    createSandboxAgentSessionProxy:
      (() => ({ send: async () => ({}), cancel: async () => {}, close: async () => {} })) as unknown as typeof actual.createSandboxAgentSessionProxy,
  }
})

import { registerAgentTools } from "../agent-tools.js"
import { bootSandboxAgentSession } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import {
  attachParentRelayStore,
  clearParentRelayGrants,
  deliverParentRelayMessage,
  mintParentRelayGrant,
  mintRemoteParentForBox,
  PARENT_RELAY_PATH,
  PARENT_RELAY_TOKEN_HEADER,
  pruneExpiredParentRelayGrants,
  resolveParentRelayGrant,
  revokeParentRelayGrantsForUnprovenAddress,
  sweepParentRelayGrants,
  type ParentRelayRegistry,
} from "../orchestration/parent-relay.js"
import { setDefaultSessionsBaseDir } from "../transcripts/transcript-writer.js"
import { setSentinelIngress, setSentinelPublicUrlSource } from "@agentproto/sentinel"

/** Wire a fake ingress guard that has proven `origin` reaches this daemon alone. */
function proveOrigin(origin: string, state: "proven" | "unproven" | "conflict" | "unready" = "proven", provenOrigin = origin): void {
  setSentinelIngress(() => ({
    instanceId: "test-ingress",
    status: () => ({ state, origin: provenOrigin }),
  }))
}

const handle = {
  provider: {
    async connect() {
      throw new Error("not expected")
    },
    async boot() {
      throw new Error("not expected")
    },
  },
  slug: "fake",
  name: "Fake",
  version: "test",
  description: "test double",
  requiresSetup: false,
  capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
  async check() {
    return true
  },
} as unknown as Parameters<typeof bootSandboxAgentSession>[0]["resolveSandboxProvider"] extends (
  slug: string,
) => infer R
  ? Awaited<R>
  : never

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_relay_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function spawnNode(
  registry: SessionsRegistry,
  opts: { parentSessionId?: string; remoteParent?: { sessionId: string; url: string; token: string } } = {},
): string {
  const desc = registry.spawnAgent({
    workspaceSlug: "w",
    cwd: "/tmp",
    agentSession: fakeAgentSession(),
    adapterSlug: "mock",
    ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
    ...(opts.remoteParent ? { remoteParent: opts.remoteParent } : {}),
    depth: opts.parentSessionId ? 1 : 0,
  })
  return desc.id
}

async function harness(opts: { registry: SessionsRegistry; callerSessionId?: string }) {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerAgentTools(server, {
    registry: opts.registry,
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test", version: "0.0.1" })
  await client.connect(clientTransport)
  return { client, close: async () => client.close() }
}

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0]!.text
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true
}

describe("parent relay: the spawn config carries the relay info", () => {
  let base: string
  const savedEnv = process.env.AGENTPROTO_PARENT_RELAY_URL
  const savedPublicEnv = process.env.AGENTPROTO_PUBLIC_URL
  const savedPublicHttpEnv = process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN

  beforeEach(() => {
    hostStarts.length = 0
    boxStartFails = false
    base = join(mkdtempSync(join(tmpdir(), "parent-relay-")), "sessions")
    setDefaultSessionsBaseDir(base)
    process.env.AGENTPROTO_PARENT_RELAY_URL = "https://host.example"
    delete process.env.AGENTPROTO_PUBLIC_URL
    delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
    setSentinelPublicUrlSource(undefined)
    setSentinelIngress(undefined)
    clearParentRelayGrants()
  })

  afterEach(() => {
    setDefaultSessionsBaseDir(undefined)
    setSentinelPublicUrlSource(undefined)
    setSentinelIngress(undefined)
    clearParentRelayGrants()
    if (savedEnv === undefined) delete process.env.AGENTPROTO_PARENT_RELAY_URL
    else process.env.AGENTPROTO_PARENT_RELAY_URL = savedEnv
    if (savedPublicEnv === undefined) delete process.env.AGENTPROTO_PUBLIC_URL
    else process.env.AGENTPROTO_PUBLIC_URL = savedPublicEnv
    if (savedPublicHttpEnv === undefined) delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
    else process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN = savedPublicHttpEnv
  })

  it("forwards a remote parent (parent id + relay url + token) into the box's own agent_start", async () => {
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts).toHaveLength(1)
    const remoteParent = hostStarts[0]?.remoteParent as
      | { sessionId: string; url: string; token: string }
      | undefined
    expect(remoteParent?.sessionId).toBe("sess_parent")
    expect(remoteParent?.url).toBe("https://host.example")
    expect(remoteParent?.token).toEqual(expect.any(String))
    expect(remoteParent?.token.length).toBeGreaterThan(8)
  })

  it("falls back to a stable, proven public origin env when no explicit relay URL is set", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com/"
    proveOrigin("https://hooks.example.com")
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    const remoteParent = hostStarts[0]?.remoteParent as { url: string } | undefined
    expect(remoteParent?.url).toBe("https://hooks.example.com")
  })

  it("falls back to a stable, proven daemon-wired public origin (config/tunnel) when no env URL is set", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    setSentinelPublicUrlSource(() => ({ url: "https://tunnel.example.com", stable: true, source: "tunnel" }))
    proveOrigin("https://tunnel.example.com")
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    const remoteParent = hostStarts[0]?.remoteParent as { url: string } | undefined
    expect(remoteParent?.url).toBe("https://tunnel.example.com")
  })

  it.each(["unproven", "conflict", "unready"] as const)(
    "does not fall back to a public origin whose ingress is %s",
    async state => {
      delete process.env.AGENTPROTO_PARENT_RELAY_URL
      process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
      proveOrigin("https://hooks.example.com", state)
      const booted = await bootSandboxAgentSession({
        sandbox: "fake",
        adapter: "fake-cli",
        cwd: "/tmp",
        explicitCwd: true,
        parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
        resolveSandboxProvider: vi.fn(async () => handle),
      })
      expect(booted.ok).toBe(true)
      expect(hostStarts[0]?.remoteParent).toBeUndefined()
    },
  )

  it("does not fall back when the proven ingress origin is a different address", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
    proveOrigin("https://hooks.example.com", "proven", "https://other.example.com")
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts[0]?.remoteParent).toBeUndefined()
  })

  it("does not fall back to an unstable tunnel origin even when it is proven", () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    setSentinelPublicUrlSource(() => ({
      url: "https://quick.trycloudflare.com",
      stable: false,
      source: "tunnel",
    }))
    proveOrigin("https://quick.trycloudflare.com")
    expect(
      mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" }),
    ).toBeUndefined()
  })

  it("ignores a malformed public origin env instead of forwarding it", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PUBLIC_URL = "https://user:pass@hooks.example.com/path?x=1"
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts).toHaveLength(1)
    expect(hostStarts[0]?.remoteParent).toBeUndefined()
  })

  it("rejects a non-loopback http public origin even when proven", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PUBLIC_URL = "http://hooks.example.com"
    proveOrigin("http://hooks.example.com")
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts[0]?.remoteParent).toBeUndefined()
  })

  it("rejects a non-loopback http explicit relay URL", () => {
    expect(
      mintRemoteParentForBox(
        { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
        { AGENTPROTO_PARENT_RELAY_URL: "http://host.example" },
      ),
    ).toBeUndefined()
  })

  it("accepts a loopback http explicit relay URL and normalizes it to an origin", () => {
    const remote = mintRemoteParentForBox(
      { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      { AGENTPROTO_PARENT_RELAY_URL: "http://localhost:7777/" },
    )
    expect(remote?.url).toBe("http://localhost:7777")
  })

  it("preserves a base path on an explicit relay URL while rejecting query/hash", () => {
    const remote = mintRemoteParentForBox(
      { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      { AGENTPROTO_PARENT_RELAY_URL: "https://host.example/agentproto/" },
    )
    expect(remote?.url).toBe("https://host.example/agentproto")
    expect(
      mintRemoteParentForBox(
        { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
        { AGENTPROTO_PARENT_RELAY_URL: "https://host.example/agentproto?x=1" },
      ),
    ).toBeUndefined()
  })

  it("rejects a path on a public origin fallback", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com/agentproto"
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts[0]?.remoteParent).toBeUndefined()
  })

  it("does not consult the daemon-wired source or ingress view for a custom env", () => {
    setSentinelPublicUrlSource(() => ({ url: "https://tunnel.example.com", stable: true, source: "tunnel" }))
    proveOrigin("https://tunnel.example.com")
    expect(
      mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" }, {}),
    ).toBeUndefined()
    // Even a custom env naming the daemon-global proven origin is rejected:
    // proof comes from the process, not from the caller-supplied env.
    expect(
      mintRemoteParentForBox(
        { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
        { AGENTPROTO_PUBLIC_URL: "https://tunnel.example.com" },
      ),
    ).toBeUndefined()
  })

  it("no relay url configured → nothing is forwarded (the box keeps today's clear error)", async () => {
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    const booted = await bootSandboxAgentSession({
      sandbox: "fake",
      adapter: "fake-cli",
      cwd: "/tmp",
      explicitCwd: true,
      parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
      resolveSandboxProvider: vi.fn(async () => handle),
    })
    expect(booted.ok).toBe(true)
    expect(hostStarts).toHaveLength(1)
    expect(hostStarts[0]?.remoteParent).toBeUndefined()
  })
})

describe("parent relay: the box forwards its report", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("a box-side message_parent is POSTed to the host's relay endpoint", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const boxSessionId = spawnNode(registry, {
      remoteParent: {
        sessionId: "sess_parent",
        url: "https://host.example",
        token: "tok_relay_123",
      },
    })
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        messageId: "msg_abcdef12",
        delivery: "enqueued",
        urgencyApplied: "next-turn",
      }),
    }))
    vi.stubGlobal("fetch", fetchMock)

    const h = await harness({ registry, callerSessionId: boxSessionId })
    try {
      const result = await h.client.callTool({
        name: "message_parent",
        arguments: { message: "done: 3 files patched", kind: "done" },
      })
      expect(isError(result)).toBeFalsy()
      const body = JSON.parse(textOf(result))
      expect(body.ok).toBe(true)
      expect(body.relayed).toBe(true)
      expect(body.parentSessionId).toBe("sess_parent")

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe(`https://host.example${PARENT_RELAY_PATH}`)
      const headers = init.headers as Record<string, string>
      expect(headers[PARENT_RELAY_TOKEN_HEADER]).toBe("tok_relay_123")
      expect(JSON.parse(String(init.body))).toEqual({
        message: "done: 3 files patched",
        kind: "done",
        urgency: "next-turn",
      })
    } finally {
      await h.close()
    }
  })

  it("a relay that refuses → the box reports the failure instead of pretending it was delivered", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const boxSessionId = spawnNode(registry, {
      remoteParent: {
        sessionId: "sess_parent",
        url: "https://host.example",
        token: "tok_relay_123",
      },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({ ok: false, error: "relay_token_unknown", message: "nope" }),
      })),
    )
    const h = await harness({ registry, callerSessionId: boxSessionId })
    try {
      const result = await h.client.callTool({
        name: "message_parent",
        arguments: { message: "half done" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("could not relay")
    } finally {
      await h.close()
    }
  })
})

describe("parent relay: the host delivers to the right parent", () => {
  it("resolves the recipient from the token (never the payload) and preserves kind/urgency", async () => {
    const sent: Array<{ to: string; from?: { sessionId?: string; relation?: string }; kind: string; urgency: string; text: string }> = []
    const fakeRegistry: ParentRelayRegistry = {
      get: (id: string) =>
        id === "sess_parent"
          ? { id: "sess_parent", status: "running" }
          : id === "sess_box"
            ? { id: "sess_box", status: "running", parentSessionId: "sess_parent" }
            : undefined,
      sendMessage: async envelope => {
        sent.push(envelope)
        return { messageId: envelope.id, queued: false, urgencyApplied: envelope.urgency }
      },
    }
    const remote = mintParentRelayGrant({
      parentSessionId: "sess_parent",
      boxSessionId: "sess_box",
      url: "https://host.example",
    })
    const result = await deliverParentRelayMessage({
      token: remote.token,
      payload: { message: "blocked on a flaky test", kind: "blocker", urgency: "steer" },
      registry: fakeRegistry,
    })
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.to).toBe("sess_parent")
    expect(sent[0]?.from?.sessionId).toBe("sess_box")
    expect(sent[0]?.from?.relation).toBe("child")
    expect(sent[0]?.kind).toBe("blocker")
    expect(sent[0]?.urgency).toBe("steer")
    expect(sent[0]?.text).toBe("blocked on a flaky test")
  })

  it("a refused delivery (parent inbox full) is a failure, not a success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-refused-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const fakeRegistry: ParentRelayRegistry = {
        get: (id: string) =>
          id === "sess_parent"
            ? { id: "sess_parent", status: "running" }
            : id === "sess_box"
              ? { id: "sess_box", status: "running", parentSessionId: "sess_parent" }
              : undefined,
        sendMessage: async envelope => ({
          messageId: envelope.id,
          queued: false,
          delivered: null,
          urgencyApplied: envelope.urgency,
          refused: "inbox-full",
        }),
      }
      // Minted ten minutes back, so a SLIDED grant would land ten minutes
      // later than the minted expiry: "not slid" is observable without
      // racing the millisecond a slide would happen in.
      const mintedAt = Date.now() - 10 * 60_000
      const remote = mintParentRelayGrant({
        parentSessionId: "sess_parent",
        boxSessionId: "sess_box",
        url: "https://host.example",
        nowMs: mintedAt,
      })
      const expiresBefore = resolveParentRelayGrant(remote.token)?.expiresAt
      const result = await deliverParentRelayMessage({
        token: remote.token,
        payload: { message: "report from the box", kind: "report", urgency: "next-turn" },
        registry: fakeRegistry,
        ledgerPath,
      })
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected a refusal")
      expect(result.code).toBe("relay_inbox_full")
      // The refusal is still recorded - as a drop, exactly once.
      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({ outcome: "dropped" })
      // ... and the grant did not slide: the relay did not work.
      expect(resolveParentRelayGrant(remote.token)?.expiresAt).toBe(expiresBefore)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes exactly one ledger line, only after sendMessage resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-ledger-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const sent: Array<{ id: string; to: string }> = []
      let resolveSend!: (value: unknown) => void
      const gate = new Promise<unknown>(resolve => {
        resolveSend = resolve
      })
      const fakeRegistry: ParentRelayRegistry = {
        get: (id: string) => ({ id, status: "running" }),
        sendMessage: async envelope => {
          sent.push({ id: envelope.id, to: envelope.to })
          return gate as never
        },
      }
      const remote = mintParentRelayGrant({
        parentSessionId: "sess_parent",
        boxSessionId: "sess_box",
        url: "https://host.example",
      })
      const pending = deliverParentRelayMessage({
        token: remote.token,
        payload: { message: "blocked", kind: "blocker", urgency: "steer" },
        registry: fakeRegistry,
        ledgerPath,
      })
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      expect(existsSync(ledgerPath)).toBe(false)

      resolveSend({
        messageId: sent[0]!.id,
        queued: false,
        urgencyApplied: "steer",
        delivered: { via: "turn" },
      })
      const result = await pending
      expect(result.ok).toBe(true)

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({
        producer: "message",
        subscriptionId: "message:parent-relay",
        type: "message.blocker",
        subject: "sess_box",
        target: { kind: "session", id: "sess_parent" },
        eventId: sent[0]!.id,
        messageId: sent[0]!.id,
        level: 3,
        cap: 3,
        rule: "sender-urgency",
        applied: false,
        outcome: "delivered",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("an unknown/expired token is refused: the payload cannot pick the recipient", async () => {
    const fakeRegistry: ParentRelayRegistry = {
      get: () => undefined,
      sendMessage: async () => {
        throw new Error("must not be called")
      },
    }
    const result = await deliverParentRelayMessage({
      token: "not-a-real-token",
      payload: { message: "hi", kind: "report", urgency: "next-turn" },
      registry: fakeRegistry,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a refusal")
    expect(result.code).toBe("relay_token_unknown")
  })

  it("the host-side delivery reaches the parent as a normal session-message envelope", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const parentId = spawnNode(registry)
    const boxId = spawnNode(registry, { parentSessionId: parentId })
    const enqueue = vi.spyOn(registry, "enqueuePrompt").mockResolvedValue({ queued: false })
    const remote = mintParentRelayGrant({
      parentSessionId: parentId,
      boxSessionId: boxId,
      url: "https://host.example",
    })
    const result = await deliverParentRelayMessage({
      token: remote.token,
      payload: { message: "report from the box", kind: "report", urgency: "next-turn" },
      registry,
    })
    expect(result.ok).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [recipient, text, opts] = enqueue.mock.calls[0] as unknown as [
      string,
      string,
      { envelope?: { to: string; from: { sessionId?: string; relation?: string }; kind: string; urgency: string }; source?: string },
    ]
    expect(recipient).toBe(parentId)
    expect(text).toBe("report from the box")
    expect(opts.envelope?.to).toBe(parentId)
    expect(opts.envelope?.from.sessionId).toBe(boxId)
    expect(opts.envelope?.from.relation).toBe("child")
    expect(opts.envelope?.kind).toBe("report")
    expect(opts.envelope?.urgency).toBe("next-turn")
    expect(opts.source).toBe(`child:${boxId}`)
  })
})

describe("parent relay: no relay configured keeps today's error", () => {
  it("a box session with no remote parent still gets the clear 'no recorded parent' error", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const boxSessionId = spawnNode(registry)
    const h = await harness({ registry, callerSessionId: boxSessionId })
    try {
      const result = await h.client.callTool({
        name: "message_parent",
        arguments: { message: "anyone there?" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("no recorded parent")
    } finally {
      await h.close()
    }
  })
})

describe("parent relay: the relay token is a secret (never on a descriptor, never on disk)", () => {
  let tmp: string
  let persistPath: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "parent-relay-secret-"))
    persistPath = join(tmp, "sessions.json")
  })

  it("keeps the token out of the descriptor, the summary and the persisted row", () => {
    const token = "tok_super_secret_value"
    const registry = createSessionsRegistry({ persistPath })
    const boxSessionId = spawnNode(registry, {
      remoteParent: { sessionId: "sess_parent", url: "https://host.example", token },
    })
    // The descriptor itself carries only the non-secret part.
    expect(registry.get(boxSessionId)?.remoteParent).toEqual({
      sessionId: "sess_parent",
      url: "https://host.example",
    })
    // ...and so does the panel summary.
    const { summaries } = registry.listSummaries()
    expect(JSON.stringify(summaries)).not.toContain(token)
    registry.shutdown()

    const raw = readFileSync(persistPath, "utf8")
    expect(raw).not.toContain(token)
    const parsed = JSON.parse(raw) as { sessions: Array<Record<string, unknown>> }
    const row = parsed.sessions.find(s => s.id === boxSessionId)
    expect(row?.remoteParent).toEqual({ sessionId: "sess_parent", url: "https://host.example" })
  })

  it("after a restart the token is gone: message_parent fails clearly instead of crashing", async () => {
    const token = "tok_super_secret_value"
    const reg1 = createSessionsRegistry({ persistPath })
    const boxSessionId = spawnNode(reg1, {
      remoteParent: { sessionId: "sess_parent", url: "https://host.example", token },
    })
    reg1.shutdown() // forces the synchronous flush

    // A fresh daemon restores the row: the remote parent survives, the
    // token does not (it was never written).
    const reg2 = createSessionsRegistry({ persistPath })
    expect(reg2.get(boxSessionId)?.remoteParent).toEqual({
      sessionId: "sess_parent",
      url: "https://host.example",
    })

    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))
    vi.stubGlobal("fetch", fetchMock)
    const h = await harness({ registry: reg2, callerSessionId: boxSessionId })
    try {
      const result = await h.client.callTool({
        name: "message_parent",
        arguments: { message: "anyone there?" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("relay token lost after restart")
      // Nothing was posted: an unauthenticated report is never sent.
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      await h.close()
      vi.unstubAllGlobals()
      reg2.shutdown()
    }
  })
})

describe("parent relay: the grant is revoked when the box session ends", () => {
  it("a host-side box session that ends can no longer report up", () => {
    const registry = createSessionsRegistry({ persist: false })
    const boxSessionId = spawnNode(registry)
    const remote = mintParentRelayGrant({
      parentSessionId: "sess_parent",
      boxSessionId,
      url: "https://host.example",
    })
    expect(resolveParentRelayGrant(remote.token)).toBeDefined()
    registry.kill(boxSessionId)
    expect(resolveParentRelayGrant(remote.token)).toBeUndefined()
  })

  it("the grant is revoked when the box boot fails", async () => {
    const savedEnv = process.env.AGENTPROTO_PARENT_RELAY_URL
    process.env.AGENTPROTO_PARENT_RELAY_URL = "https://host.example"
    boxStartFails = true
    hostStarts.length = 0
    try {
      const booted = await bootSandboxAgentSession({
        sandbox: "fake",
        adapter: "fake-cli",
        cwd: "/tmp",
        explicitCwd: true,
        parentRelay: { parentSessionId: "sess_parent", boxSessionId: "sess_box" },
        resolveSandboxProvider: vi.fn(async () => handle),
      })
      expect(booted.ok).toBe(false)
      const remoteParent = hostStarts[0]?.remoteParent as { token: string } | undefined
      expect(remoteParent?.token).toEqual(expect.any(String))
      // The grant was minted before the boot, so the failure path revokes it.
      expect(resolveParentRelayGrant(remoteParent?.token)).toBeUndefined()
    } finally {
      boxStartFails = false
      if (savedEnv === undefined) delete process.env.AGENTPROTO_PARENT_RELAY_URL
      else process.env.AGENTPROTO_PARENT_RELAY_URL = savedEnv
    }
  })
})

describe("parent relay: expired grants are pruned and a used grant slides", () => {
  it("an expired grant is dropped (and the sweep drops it from the map)", () => {
    const remote = mintParentRelayGrant({
      parentSessionId: "sess_parent",
      boxSessionId: "sess_box",
      url: "https://host.example",
      ttlMs: 1000,
      nowMs: 1000,
    })
    expect(resolveParentRelayGrant(remote.token, 1500)).toBeDefined()
    expect(resolveParentRelayGrant(remote.token, 2500)).toBeUndefined()
    // The sweep drops the dead grant (it was already dropped on resolve).
    expect(pruneExpiredParentRelayGrants(2500)).toBe(0)
  })

  it("a grant that keeps being used does not expire at the original deadline", async () => {
    const now = 1_000_000
    const remote = mintParentRelayGrant({
      parentSessionId: "sess_parent",
      boxSessionId: "sess_box",
      url: "https://host.example",
      ttlMs: 1000,
      nowMs: now,
    })
    const fakeRegistry: ParentRelayRegistry = {
      get: (id: string) => ({ id, status: "running" }),
      sendMessage: async envelope => ({
        messageId: envelope.id,
        queued: false,
        urgencyApplied: envelope.urgency,
      }),
    }
    const result = await deliverParentRelayMessage({
      token: remote.token,
      payload: { message: "still working", kind: "report", urgency: "next-turn" },
      registry: fakeRegistry,
      nowMs: now + 500,
    })
    expect(result.ok).toBe(true)
    // The window slid: the grant is alive past its ORIGINAL deadline.
    const slid = resolveParentRelayGrant(remote.token, now + 1200)
    expect(slid).toBeDefined()
    expect(slid?.expiresAt).toBe(now + 500 + 1000)
  })
})


describe("parent relay: public-origin grants are revoked when the address is no longer proven", () => {
  const savedEnv = {
    relay: process.env.AGENTPROTO_PARENT_RELAY_URL,
    publicUrl: process.env.AGENTPROTO_PUBLIC_URL,
    publicHttp: process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN,
  }

  beforeEach(() => {
    clearParentRelayGrants()
    delete process.env.AGENTPROTO_PARENT_RELAY_URL
    delete process.env.AGENTPROTO_PUBLIC_URL
    delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
    setSentinelPublicUrlSource(undefined)
    setSentinelIngress(undefined)
  })

  afterEach(() => {
    clearParentRelayGrants()
    setSentinelPublicUrlSource(undefined)
    setSentinelIngress(undefined)
    if (savedEnv.relay === undefined) delete process.env.AGENTPROTO_PARENT_RELAY_URL
    else process.env.AGENTPROTO_PARENT_RELAY_URL = savedEnv.relay
    if (savedEnv.publicUrl === undefined) delete process.env.AGENTPROTO_PUBLIC_URL
    else process.env.AGENTPROTO_PUBLIC_URL = savedEnv.publicUrl
    if (savedEnv.publicHttp === undefined) delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
    else process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN = savedEnv.publicHttp
  })

  it("keeps a grant valid while the same public origin stays proven", async () => {
    process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
    proveOrigin("https://hooks.example.com")
    const remote = mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" })
    expect(remote).toBeDefined()
    expect(resolveParentRelayGrant(remote!.token)?.publicOrigin).toBe("https://hooks.example.com")
    const fakeRegistry: ParentRelayRegistry = {
      get: (id: string) => ({ id, status: "running" }),
      sendMessage: async envelope => ({ messageId: envelope.id, queued: false, urgencyApplied: envelope.urgency }),
    }
    const result = await deliverParentRelayMessage({
      token: remote!.token,
      payload: { message: "still here", kind: "report", urgency: "next-turn" },
      registry: fakeRegistry,
    })
    expect(result.ok).toBe(true)
  })

  it.each(["unproven", "conflict"] as const)(
    "revokes the grant and refuses delivery when the address proof becomes %s (definitive negative)",
    async state => {
      process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
      proveOrigin("https://hooks.example.com")
      const remote = mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" })!
      proveOrigin("https://hooks.example.com", state)
      expect(resolveParentRelayGrant(remote.token)).toBeUndefined()
      // A re-proved but DIFFERENT address is not the one this grant was minted for.
      proveOrigin("https://hooks.example.com", "proven", "https://other.example.com")
      const registry: ParentRelayRegistry = {
        get: () => ({ id: "sess_parent", status: "running" }),
        sendMessage: async () => {
          throw new Error("must not be called")
        },
      }
      const result = await deliverParentRelayMessage({
        token: remote.token,
        payload: { message: "report", kind: "report", urgency: "next-turn" },
        registry,
      })
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected a refusal")
      expect(result.code).toBe("relay_token_unknown")
    },
  )

  it("keeps the grant during an unready proof (fail closed on delivery, no revocation), then delivers after re-prove", async () => {
    process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
    proveOrigin("https://hooks.example.com")
    const remote = mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" })!
    const token = remote.token

    // Proof becomes unready (e.g. daemon restart before refresh): delivery
    // must fail closed, but the grant must NOT be destroyed.
    proveOrigin("https://hooks.example.com", "unready")
    expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
    const registry: ParentRelayRegistry = {
      get: () => ({ id: "sess_parent", status: "running" }),
      sendMessage: async envelope => ({ messageId: envelope.id, queued: false, urgencyApplied: envelope.urgency }),
    }
    const refused = await deliverParentRelayMessage({
      token,
      payload: { message: "report", kind: "report", urgency: "next-turn" },
      registry,
    })
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("expected a refusal")
    expect(refused.code).toBe("relay_token_unknown")

    // Once the same origin is re-proven, the kept grant works again.
    proveOrigin("https://hooks.example.com", "proven")
    expect(resolveParentRelayGrant(token)?.publicOrigin).toBe("https://hooks.example.com")
    const delivered = await deliverParentRelayMessage({
      token,
      payload: { message: "back", kind: "report", urgency: "next-turn" },
      registry,
    })
    expect(delivered.ok).toBe(true)
  })

  it("revokes the grant when the address changes to another proven origin", () => {
    process.env.AGENTPROTO_PUBLIC_URL = "https://old.example.com"
    proveOrigin("https://old.example.com")
    const remote = mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" })!
    proveOrigin("https://new.example.com")
    expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(1)
    expect(resolveParentRelayGrant(remote.token)).toBeUndefined()
  })

  it("the sweep revokes an unproven-address grant instead of renewing it, even with live sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-address-sweep-"))
    try {
      attachParentRelayStore({ dir, liveness: () => "live" })
      const now = 1_000_000
      process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
      proveOrigin("https://hooks.example.com")
      const short = mintParentRelayGrant({
        parentSessionId: "sess_p",
        boxSessionId: "sess_b",
        url: "https://hooks.example.com",
        publicOrigin: "https://hooks.example.com",
        ttlMs: 1000,
        nowMs: now,
      })
      // The address proof is gone before the grant's renewal window.
      proveOrigin("https://hooks.example.com", "unproven")
      expect(sweepParentRelayGrants(now + 600)).toEqual({ pruned: 0, revoked: 1, renewed: 0 })
      expect(resolveParentRelayGrant(short.token, now + 600)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("the sweep keeps (but does not renew) a grant while the proof is unready, and prunes it once it expires", () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-address-unready-sweep-"))
    try {
      attachParentRelayStore({ dir, liveness: () => "live" })
      const now = 1_000_000
      process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
      proveOrigin("https://hooks.example.com")
      const short = mintParentRelayGrant({
        parentSessionId: "sess_p",
        boxSessionId: "sess_b",
        url: "https://hooks.example.com",
        publicOrigin: "https://hooks.example.com",
        ttlMs: 1000,
        nowMs: now,
      })
      // Unready: fail closed (no renewal) but keep the grant.
      proveOrigin("https://hooks.example.com", "unready")
      expect(sweepParentRelayGrants(now + 600)).toEqual({ pruned: 0, revoked: 0, renewed: 0 })
      // Grant is still there (kept) but delivery fails closed while unready.
      proveOrigin("https://hooks.example.com", "unready")
      expect(resolveParentRelayGrant(short.token, now + 600)).toBeUndefined()
      // Re-prove before expiry: the kept grant works again (and can be renewed).
      proveOrigin("https://hooks.example.com", "proven")
      expect(resolveParentRelayGrant(short.token, now + 600)?.publicOrigin).toBe("https://hooks.example.com")

      // If it stays unready past its expiry, normal expiry pruning applies.
      proveOrigin("https://hooks.example.com", "unready")
      expect(sweepParentRelayGrants(now + 2001)).toEqual({ pruned: 1, revoked: 0, renewed: 0 })
      proveOrigin("https://hooks.example.com", "proven")
      expect(resolveParentRelayGrant(short.token, now + 2002)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a persisted public-origin grant survives an unready restart window and delivers after re-prove", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-address-restart-"))
    try {
      process.env.AGENTPROTO_PUBLIC_URL = "https://hooks.example.com"
      proveOrigin("https://hooks.example.com")
      attachParentRelayStore({ dir })
      const remote = mintRemoteParentForBox({ parentSessionId: "sess_p", boxSessionId: "sess_b" })!
      const token = remote.token
      clearParentRelayGrants()
      // Simulate a daemon restart: grants reloaded from disk, ingress guard
      // starts unready (proof not yet computed).
      attachParentRelayStore({ dir })
      proveOrigin("https://hooks.example.com", "unready")
      // Unready must NOT revoke the persisted grant.
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
      const registry: ParentRelayRegistry = {
        get: (id: string) => ({ id, status: "running" }),
        sendMessage: async envelope => ({ messageId: envelope.id, queued: false, urgencyApplied: envelope.urgency }),
      }
      // Delivery fails closed while unready (no proof yet)...
      const refused = await deliverParentRelayMessage({
        token,
        payload: { message: "report", kind: "report", urgency: "next-turn" },
        registry,
      })
      expect(refused.ok).toBe(false)
      // ...but the grant is still there and works once the address is re-proven.
      proveOrigin("https://hooks.example.com", "proven")
      expect(resolveParentRelayGrant(token)?.publicOrigin).toBe("https://hooks.example.com")
      const delivered = await deliverParentRelayMessage({
        token,
        payload: { message: "back", kind: "report", urgency: "next-turn" },
        registry,
      })
      expect(delivered.ok).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("an explicit AGENTPROTO_PARENT_RELAY_URL grant does not depend on ingress proof", () => {
    process.env.AGENTPROTO_PARENT_RELAY_URL = "https://host.example"
    // Even a definitive negative / unready ingress verdict must not touch an
    // explicit opt-in grant (it was never bound to a public origin).
    proveOrigin("https://hooks.example.com", "unready")
    const remote = mintRemoteParentForBox({ parentSessionId: "sess_parent", boxSessionId: "sess_box" })!
    expect(resolveParentRelayGrant(remote.token)?.publicOrigin).toBeUndefined()
    expect(resolveParentRelayGrant(remote.token)).toBeDefined()
    expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
    expect(resolveParentRelayGrant(remote.token)).toBeDefined()
    proveOrigin("https://hooks.example.com", "conflict")
    expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
    expect(resolveParentRelayGrant(remote.token)).toBeDefined()
  })

  it("a persisted explicit AGENTPROTO_PARENT_RELAY_URL grant survives restart and definitive ingress verdicts", () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-explicit-restart-"))
    try {
      process.env.AGENTPROTO_PARENT_RELAY_URL = "https://host.example"
      attachParentRelayStore({ dir })
      const remote = mintRemoteParentForBox({ parentSessionId: "sess_p", boxSessionId: "sess_b" })!
      const token = remote.token
      // Simulate daemon restart: reload persisted grants from disk.
      clearParentRelayGrants()
      attachParentRelayStore({ dir })

      // No ingress view / definitive negative must not revoke an explicit grant.
      proveOrigin("https://hooks.example.com", "unproven")
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
      expect(resolveParentRelayGrant(token)?.parentSessionId).toBe("sess_p")

      // Proven for some other origin also must not revoke it.
      proveOrigin("https://other.example.com", "proven", "https://other.example.com")
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
      expect(resolveParentRelayGrant(token)?.parentSessionId).toBe("sess_p")

      // Unready likewise keeps it (and delivery would fail closed, but the
      // grant itself is not revoked).
      proveOrigin("https://hooks.example.com", "unready")
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
      // resolve fails closed during unready? No - explicit-env grants have
      // originBinding "explicit-env" so grantAddressProofState returns proven.
      expect(resolveParentRelayGrant(token)?.parentSessionId).toBe("sess_p")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a legacy unbound grant (persisted before publicOrigin binding, ambiguous origin) is revoked at the first definitive verdict but kept during unready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parent-relay-legacy-unbound-"))
    try {
      // Simulate a pre-#4405 persisted grant: no publicOrigin field at all.
      // (Could have been a fallback grant OR an explicit opt-in; the stored
      // data cannot tell them apart, so the fail-closed choice is to revoke on
      // the first definitive verdict.)
      const token = "legacy-token-0123456789abcdef0123456789ab"
      const tokenHash = createHash("sha256").update(token, "utf8").digest("hex")
      const now = Date.now()
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, "parent-relay-grants.json"),
        JSON.stringify({
          version: 1,
          grants: [
            {
              tokenHash,
              parentSessionId: "sess_p",
              boxSessionId: "sess_b",
              expiresAt: now + 60_000,
              ttlMs: 60_000,
            },
          ],
        }),
      )

      // Restart window: ingress unready. The legacy grant must NOT be revoked.
      proveOrigin("https://hooks.example.com", "unready")
      attachParentRelayStore({ dir })
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(0)
      const registry: ParentRelayRegistry = {
        get: (id: string) => ({ id, status: "running" }),
        sendMessage: async envelope => ({ messageId: envelope.id, queued: false, urgencyApplied: envelope.urgency }),
      }
      // Delivery fails closed while unready (cannot prove the grant's origin).
      const refused = await deliverParentRelayMessage({
        token,
        payload: { message: "report", kind: "report", urgency: "next-turn" },
        registry,
      })
      expect(refused.ok).toBe(false)

      // First definitive verdict (proven or unproven) revokes the ambiguous
      // legacy grant (fail closed - we cannot attribute it to an explicit
      // opt-in). Here the verdict is "proven" for some origin.
      proveOrigin("https://hooks.example.com", "proven")
      expect(revokeParentRelayGrantsForUnprovenAddress()).toBe(1)
      expect(resolveParentRelayGrant(token)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
