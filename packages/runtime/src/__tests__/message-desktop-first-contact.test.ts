/**
 * A root (or same-workspace) verified session may write FIRST to a Claude
 * Desktop conversation row (`claude-desktop`, `cc:<id>`): those rows are
 * created by the chat's own hooks with no owner and no workspace, so no tree
 * relation can hold (rule `messaging.externalInbound`). Capped at steer,
 * flagged unverified; every other pair stays refused.
 */

import { describe, it, expect, vi } from "vitest"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerMessageTools } from "../message-tools.js"
import { registerSessionTools } from "../session-tools.js"
import { decide, EXTERNAL_INBOUND_RULE } from "../permissions.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions.js"
import type { AgentSessionLike, AgentStreamEvent, SessionDescriptor } from "../sessions.js"

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    // eslint-disable-next-line require-yield
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function spawn(registry: SessionsRegistry, slug: string, label: string, parent?: string): SessionDescriptor {
  return registry.spawnAgent({
    workspaceSlug: slug,
    cwd: "/tmp",
    agentSession: fakeAgentSession(),
    adapterSlug: "mock",
    label,
    depth: parent ? 1 : 0,
    ...(parent ? { parentSessionId: parent } : {}),
  })
}

const CHAT = "cc:a566c318-da3a-40c1-9128-30a48e8def12"

/** A fake Claude Desktop store: one `local_*.json` per chat. */
function desktopStore(chats: Array<{ id: string; title: string; cwd: string; last?: number }>): string {
  const dir = mkdtempSync(join(tmpdir(), "desktop-store-"))
  chats.forEach((c, i) => {
    writeFileSync(
      join(dir, `local_${i}.json`),
      JSON.stringify({ cliSessionId: c.id, title: c.title, cwd: c.cwd, lastActivityAt: c.last ?? 1_700_000_000_000 + i }),
    )
  })
  return dir
}

async function send(
  registry: SessionsRegistry,
  caller: string,
  args: Record<string, unknown>,
  claudeSessionsDirs?: string[],
) {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerMessageTools(server, {
    registry,
    callerSessionId: caller,
    allowSameWorkspace: true,
    ...(claudeSessionsDirs ? { desktopListOptions: { claudeSessionsDirs, codexHome: join(tmpdir(), "no-codex") } } : {}),
  })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  const client = new Client({ name: "t", version: "0" })
  await client.connect(c)
  const r = await client.callTool({ name: "message_send", arguments: args })
  const body = JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>
  await client.close()
  return { isError: (r as { isError?: boolean }).isError === true, body }
}

function world() {
  const registry = createSessionsRegistry({ persist: false })
  vi.spyOn(registry, "enqueuePrompt").mockResolvedValue({ queued: false })
  registry.touchExternal({ id: CHAT, host: "claude-desktop" })
  registry.touchExternal({ id: "claude-desktop", host: "claude-desktop" })
  return registry
}

describe("first message to a Claude Desktop conversation", () => {
  it("a root session may write to a cc:<id> row, capped at steer and flagged unverified", async () => {
    const registry = world()
    const brain = spawn(registry, "ws-a", "brain")
    const r = await send(registry, brain.id, { to: CHAT, text: "hello", urgency: "interrupt" })
    expect(r.isError).toBe(false)
    expect(r.body).toMatchObject({ ok: true, to: CHAT, recipientUnverified: true })
    expect(r.body.urgencyApplied).toBe("steer")
  })

  it("a root session may write to the shared claude-desktop row", async () => {
    const registry = world()
    const brain = spawn(registry, "ws-a", "brain")
    const r = await send(registry, brain.id, { to: "claude-desktop", text: "hello" })
    expect(r.isError).toBe(false)
    expect(r.body.recipientUnverified).toBe(true)
  })

  it("a child session without a shared workspace with the row stays refused", async () => {
    const registry = world()
    const brain = spawn(registry, "ws-a", "brain")
    const child = spawn(registry, "ws-a", "child", brain.id)
    const r = await send(registry, child.id, { to: CHAT, text: "hello" })
    expect(r.isError).toBe(true)
    expect(r.body.error ?? r.body.code).toMatch(/forbidden_recipient/)
  })

  it("a non-root session sharing the row's workspace slug is admitted", async () => {
    const registry = world()
    registry.touchExternal({ id: "cc:ws-chat", host: "claude-desktop", workspaceSlug: "ws-a" })
    const brain = spawn(registry, "ws-a", "brain")
    const child = spawn(registry, "ws-a", "child", brain.id)
    const r = await send(registry, child.id, { to: "cc:ws-chat", text: "hello", urgency: "interrupt" })
    expect(r.body.urgencyApplied).toBe("steer")
    // Admitted by the ordinary same-workspace relation, yet still flagged and capped.
    expect(r.isError).toBe(false)
    expect(r.body.recipientUnverified).toBe(true)
    const other = spawn(registry, "ws-b", "other", brain.id)
    expect((await send(registry, other.id, { to: "cc:ws-chat", text: "hello" })).isError).toBe(true)
  })

  it("an unverified external sender is not admitted by this rule", () => {
    const registry = world()
    const chat = registry.get(CHAT)!
    const shared = registry.get("claude-desktop")!
    const d = decide({ kind: "session", session: chat }, "session.message", { kind: "session", session: shared }, {})
    expect(d.rule).not.toBe(EXTERNAL_INBOUND_RULE)
  })

  it("a non-Desktop external row is not opened", () => {
    const registry = world()
    registry.touchExternal({ id: "other-tool", host: "other" })
    const brain = spawn(registry, "ws-a", "brain")
    const d = decide(
      { kind: "session", session: brain },
      "session.message",
      { kind: "session", session: registry.get("other-tool")! },
      {},
    )
    expect(d.allow).toBe(false)
  })
})

describe("addressing a Desktop conversation by title", () => {
  const A = "cc:aaaaaaaa-0000-0000-0000-000000000001"
  const B = "cc:bbbbbbbb-0000-0000-0000-000000000002"
  const C = "cc:cccccccc-0000-0000-0000-000000000003"
  function titled() {
    const registry = world()
    for (const id of [A, B, C]) registry.touchExternal({ id, host: "claude-desktop" })
    const dir = desktopStore([
      { id: A.slice(3), title: "Fix billing webhook", cwd: "/tmp/billing" },
      { id: B.slice(3), title: "Billing dashboard polish", cwd: "/tmp/dash" },
      { id: C.slice(3), title: "Release notes", cwd: "/tmp/notes" },
    ])
    return { registry, dirs: [dir] }
  }

  it("an exact title reaches that conversation", async () => {
    const { registry, dirs } = titled()
    const brain = spawn(registry, "ws-a", "brain")
    const r = await send(registry, brain.id, { to: "title:release notes", text: "hi" }, dirs)
    expect(r.isError).toBe(false)
    expect(r.body.to).toBe(C)
  })

  it("a unique substring is accepted", async () => {
    const { registry, dirs } = titled()
    const brain = spawn(registry, "ws-a", "brain")
    const r = await send(registry, brain.id, { to: "title:webhook", text: "hi" }, dirs)
    expect(r.body.to).toBe(A)
  })

  it("an ambiguous title is refused with the candidates, nothing is sent", async () => {
    const { registry, dirs } = titled()
    const brain = spawn(registry, "ws-a", "brain")
    const r = await send(registry, brain.id, { to: "title:billing", text: "hi" }, dirs)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.body)).toContain("ambiguous_title")
    expect(JSON.stringify(r.body)).toContain(A)
    expect(JSON.stringify(r.body)).toContain(B)
  })

  it("an unknown title, or a chat that never registered, is refused", async () => {
    const { registry, dirs } = titled()
    const brain = spawn(registry, "ws-a", "brain")
    const none = await send(registry, brain.id, { to: "title:nothing like it", text: "hi" }, dirs)
    expect(JSON.stringify(none.body)).toContain("no_such_conversation")
    const dir2 = desktopStore([{ id: "dddddddd-0000-0000-0000-000000000004", title: "Ghost chat", cwd: "/tmp" }])
    const ghost = await send(registry, brain.id, { to: "title:ghost chat", text: "hi" }, [dir2])
    expect(JSON.stringify(ghost.body)).toContain("not_registered")
  })
})

describe("session_list includeExternal", () => {
  async function list(registry: SessionsRegistry, args: Record<string, unknown>, claudeSessionsDirs?: string[]) {
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    registerSessionTools(server, {
      registry,
      ...(claudeSessionsDirs ? { desktopListOptions: { claudeSessionsDirs, codexHome: join(tmpdir(), "no-codex") } } : {}),
    } as never)
    const [c, s] = InMemoryTransport.createLinkedPair()
    await server.connect(s)
    const client = new Client({ name: "t", version: "0" })
    await client.connect(c)
    const r = await client.callTool({ name: "session_list", arguments: args })
    const body = JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as { sessions: Array<Record<string, any>> }
    await client.close()
    return body.sessions
  }

  it("hides external rows by default and shows them with host and lastSeenAt on request", async () => {
    const registry = world()
    spawn(registry, "ws-a", "brain")
    expect((await list(registry, {})).some(s => s.kind === "external")).toBe(false)
    const rows = await list(registry, { includeExternal: true })
    const chat = rows.find(s => s.id === CHAT)
    expect(chat).toMatchObject({ kind: "external", externalHost: "claude-desktop" })
    expect(chat?.lastSeenAt).toBeTruthy()
    const only = await list(registry, { kind: "external" })
    expect(only.every(s => s.kind === "external")).toBe(true)
    expect(only.length).toBe(2)
  })

  it("shows the Desktop title, cwd, repo and last activity of a cc:<id> row", async () => {
    const registry = world()
    const repo = mkdtempSync(join(tmpdir(), "repo-"))
    mkdirSync(join(repo, ".git"))
    mkdirSync(join(repo, "packages"))
    const cwd = join(repo, "packages")
    const dir = desktopStore([{ id: CHAT.slice(3), title: "Fix billing webhook", cwd }])
    const rows = await list(registry, { includeExternal: true }, [dir])
    const chat = rows.find(s => s.id === CHAT)!
    expect(chat.desktop).toMatchObject({
      title: "Fix billing webhook",
      cwd,
      repo: repo.split("/").pop(),
    })
    expect(chat.desktop.lastActivityAt).toMatch(/^20/)
  })
})
