import { describe, expect, it, vi } from "vitest"

import { AppPanelController, type AppDaemon } from "./appPanelController.js"

/** A capturing host: collects every message the controller posts back. */
function createHost() {
  const posts: unknown[] = []
  return { posts, post: (msg: unknown) => void posts.push(msg) }
}

function stubDaemon(over: Partial<AppDaemon> = {}): AppDaemon {
  return {
    appToolCall: vi.fn().mockResolvedValue({ ok: true }),
    mcpCall: vi.fn().mockResolvedValue({ ok: true }),
    ...over,
  }
}

const HS_ID = "__handshake__"

/** The host refuses every view request until the handshake is done, as a real
 *  panel does first (panel-bridge.ts initBridge): run it before the first
 *  message, and keep its reply out of what the tests assert on. */
function withHandshake(
  make: (post: (msg: unknown) => void) => AppPanelController,
  post: (msg: unknown) => void,
): AppPanelController {
  const ctrl = make((msg) => {
    if ((msg as { id?: unknown }).id !== HS_ID) post(msg)
  })
  const handle = ctrl.handleMessage.bind(ctrl)
  const done = (async () => {
    await handle({
      jsonrpc: "2.0",
      id: HS_ID,
      method: "ui/initialize",
      params: {
        appInfo: { name: "test-panel", version: "0.1.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    })
    await handle({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} })
  })()
  ctrl.handleMessage = async (msg) => {
    await done
    return handle(msg)
  }
  return ctrl
}

function controller(daemon: AppDaemon, post: (msg: unknown) => void): AppPanelController {
  return withHandshake((p) => new AppPanelController({ appId: "mail-triage", daemon, post: p }), post)
}

/** A builtin panel's controller — the work board, whose html calls daemon
 *  tools by their real names rather than wrapping them in `app_tool_call`. */
function builtinController(daemon: AppDaemon, post: (msg: unknown) => void): AppPanelController {
  return withHandshake(
    (p) =>
      new AppPanelController({
        appId: "@agentproto/work-board",
        daemon,
        post: p,
        builtinTools: ["task_list", "task_claim", "task_update", "task_create"],
      }),
    post,
  )
}

/** Unwrap the panel's callTool envelope: content[0].text JSON-parsed. */
function unwrap(result: unknown): unknown {
  const content = (result as { content?: { text?: string }[] }).content
  return JSON.parse(content?.[0]?.text ?? "null")
}

describe("AppPanelController", () => {
  it("answers ui/initialize with an inline-only hostContext", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    // A real ui/initialize request (packages/apps panel-bridge.ts's
    // initBridge()) carries appInfo/appCapabilities/protocolVersion —
    // AppBridge's own request schema requires all three and rejects a bare
    // `{}`, unlike the pre-port hand-rolled dispatcher this controller used
    // to run, which never validated its params at all.
    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: {
        appInfo: { name: "test-panel", version: "0.1.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    })

    // AppBridge answers the real MCP-Apps handshake result, not just the
    // hostContext the pre-port dispatcher hand-rolled — protocolVersion,
    // hostCapabilities and hostInfo come along for free from wrapping the
    // official implementation instead of reimplementing it.
    expect(host.posts).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2026-01-26",
          hostCapabilities: { serverTools: {} },
          hostInfo: { name: "agentproto-vscode", version: "1.0.0" },
          hostContext: { displayMode: "inline", availableDisplayModes: ["inline"] },
        },
      },
    ])
  })

  it("ignores notifications (no id) without posting a response", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    await ctrl.handleMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} })

    expect(host.posts).toEqual([])
  })

  it("answers ui/request-display-mode with the one mode it has", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/request-display-mode",
      params: { mode: "fullscreen" },
    })

    expect(host.posts).toEqual([{ jsonrpc: "2.0", id: 2, result: { mode: "inline" } }])
  })

  it("accepts-and-drops ui/message and ui/update-model-context with an empty result", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "ui/message",
      params: { role: "user", content: [{ type: "text", text: "hi" }] },
    })
    await ctrl.handleMessage({ jsonrpc: "2.0", id: 4, method: "ui/update-model-context", params: {} })

    expect(host.posts).toEqual([
      { jsonrpc: "2.0", id: 3, result: {} },
      { jsonrpc: "2.0", id: 4, result: {} },
    ])
  })

  it("unpacks the bridge's app_tool_call routing, pinning the panel's appId", async () => {
    const host = createHost()
    const appToolCall = vi.fn().mockResolvedValue({ mails: [] })
    const ctrl = controller(stubDaemon({ appToolCall }), host.post)

    // The served panels route every tool through app_tool_call themselves
    // (callApp in mail-triage/ui.ts) — the appId they pass is ignored in
    // favour of the panel's own.
    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "app_tool_call",
        arguments: { appId: "some-other-app", tool: "mail_list", args: { folder: "inbox" } },
      },
    })

    expect(appToolCall).toHaveBeenCalledWith("mail-triage", "mail_list", { folder: "inbox" })
    expect(unwrap((host.posts[0] as { result: unknown }).result)).toEqual({ mails: [] })
  })

  it("maps a direct tools/call name onto appToolCall under the panel's appId", async () => {
    const host = createHost()
    const appToolCall = vi.fn().mockResolvedValue({ ok: true })
    const ctrl = controller(stubDaemon({ appToolCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "mail_archive", arguments: { id: "m1" } },
    })

    expect(appToolCall).toHaveBeenCalledWith("mail-triage", "mail_archive", { id: "m1" })
    expect(unwrap((host.posts[0] as { result: unknown }).result)).toEqual({ ok: true })
  })

  it("surfaces a daemon tool failure as a JSON-RPC -32000 error", async () => {
    const host = createHost()
    const appToolCall = vi.fn().mockRejectedValue(new Error("not in allowlist"))
    const ctrl = controller(stubDaemon({ appToolCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "forbidden_tool", arguments: {} },
    })

    expect(host.posts[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32000, message: expect.stringContaining("not in allowlist") },
    })
  })

  it("rejects an app_tool_call with no tool name without hitting the daemon", async () => {
    const host = createHost()
    const appToolCall = vi.fn()
    const ctrl = controller(stubDaemon({ appToolCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "app_tool_call", arguments: {} },
    })

    expect(appToolCall).not.toHaveBeenCalled()
    expect(host.posts[0]).toMatchObject({
      id: 8,
      error: { message: expect.stringContaining("tool required") },
    })
  })

  it("dispatches a builtin panel's tools/call straight to the daemon, not app_tool_call", async () => {
    const host = createHost()
    const mcpCall = vi.fn().mockResolvedValue({ boardId: "ws:agentproto", tasks: [] })
    const appToolCall = vi.fn()
    const ctrl = builtinController(stubDaemon({ mcpCall, appToolCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "task_list", arguments: { boardId: "ws:agentproto", full: true } },
    })

    // app_tool_call would reject a builtin's appId — it has no app record.
    expect(appToolCall).not.toHaveBeenCalled()
    expect(mcpCall).toHaveBeenCalledWith("task_list", { boardId: "ws:agentproto", full: true })
    expect(unwrap((host.posts[0] as { result: unknown }).result)).toEqual({
      boardId: "ws:agentproto",
      tasks: [],
    })
  })

  it("refuses a builtin tool outside the panel's allowlist without hitting the daemon", async () => {
    const host = createHost()
    const mcpCall = vi.fn()
    const ctrl = builtinController(stubDaemon({ mcpCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "session_gc", arguments: {} },
    })

    expect(mcpCall).not.toHaveBeenCalled()
    expect(host.posts[0]).toMatchObject({
      id: 21,
      error: { code: -32000, message: expect.stringContaining("is not allowed") },
    })
  })

  it("does not let a builtin panel smuggle a tool through app_tool_call", async () => {
    const host = createHost()
    const mcpCall = vi.fn()
    const appToolCall = vi.fn()
    const ctrl = builtinController(stubDaemon({ mcpCall, appToolCall }), host.post)

    await ctrl.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "app_tool_call", arguments: { tool: "session_gc", args: {} } },
    })

    expect(mcpCall).not.toHaveBeenCalled()
    expect(appToolCall).not.toHaveBeenCalled()
    expect(host.posts[0]).toMatchObject({
      id: 22,
      error: { message: expect.stringContaining("is not allowed") },
    })
  })

  it("answers an unknown method with a -32601 error", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    await ctrl.handleMessage({ jsonrpc: "2.0", id: 9, method: "ui/does-not-exist", params: {} })

    expect(host.posts[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32601, message: expect.stringContaining("unsupported method") },
    })
  })

  it("ignores non-JSON-RPC traffic", async () => {
    const host = createHost()
    const ctrl = controller(stubDaemon(), host.post)

    await ctrl.handleMessage({ hello: "world" })
    await ctrl.handleMessage(null)
    await ctrl.handleMessage("nope")

    expect(host.posts).toEqual([])
  })
})
