/**
 * Real-DOM coverage for `@agentproto/config`'s edit flows (PR-7): the panel
 * is loaded through jsdom with `runScripts: "dangerously"` and a fake
 * `window.McpApp` bridge stands in for the daemon, the same pattern
 * `packages/vscode/src/webview/panelBridgeStandalone.dom.test.ts` uses for
 * `WORK_BOARD_HTML` — a real guest script driven against a scripted bridge,
 * not a hand-modeled re-implementation of the panel's logic.
 *
 * Each test stubs exactly the daemon tool calls its flow needs; every other
 * tool call gets the same "unknown daemon tool" text a pre-PR-2 daemon
 * would answer, which the panel already tolerates.
 */
import type { DomElement, DomWindow } from "jsdom"
import { JSDOM } from "jsdom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { CONFIG_HTML } from "../config/ui.js"

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true }

interface ToolCall {
  tool: string
  args: Record<string, unknown>
}

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] }
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

type ToolHandler = (args: Record<string, unknown>) => ToolResult

interface Panel {
  window: DomWindow
  calls: ToolCall[]
  updateModelContextCalls: unknown[]
  teardown(): void
}

const openWindows: DomWindow[] = []

/** Minimal fixtures every section's initial load needs so a test that only
 *  cares about ONE flow doesn't have to hand-write every tool response. */
function baseHandlers(): Record<string, ToolHandler> {
  return {
    daemon_health: () => ok({ version: "1.2.3" }),
    auth_profile_list: () => ok({ profiles: [] }),
    usage_rollup: () => ok({ window: "7d", total: {} }),
    harness_preset_list: () => ok({ presets: [] }),
    remote_status: () => ok({ enabled: false }),
    pair_list: () => ok({ pairings: [] }),
    tunnel_list: () => ok({ tunnels: [] }),
    adapter_list: () => ok({ adapters: [] }),
    harness_capabilities: () => ok({ capabilities: [] }),
    role_list: () => ok({ roles: [] }),
    catalog_models: () => ok({ routes: [] }),
    config_get: () => ok({ revision: "rev1", path: "/tmp/config.json", keys: [] }),
  }
}

function renderPanel(overrides: Record<string, ToolHandler>): Panel {
  const calls: ToolCall[] = []
  const updateModelContextCalls: unknown[] = []
  const handlers = { ...baseHandlers(), ...overrides }
  let teardownCb: (() => void) | undefined

  const dom = new JSDOM(CONFIG_HTML, {
    runScripts: "dangerously",
    url: "https://example.test/",
    beforeParse(window) {
      window.McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (name: string, args: Record<string, unknown>) => {
              if (name !== "app_tool_call") return Promise.resolve(ok({}))
              const tool = String(args.tool)
              const toolArgs = (args.args as Record<string, unknown>) ?? {}
              calls.push({ tool, args: toolArgs })
              const handler = handlers[tool]
              if (!handler) return Promise.resolve(fail(`unknown daemon tool: ${tool}`))
              return Promise.resolve(handler(toolArgs))
            },
            updateModelContext: (ctx: unknown) => {
              updateModelContextCalls.push(ctx)
              return Promise.resolve()
            },
            openLink: () => {},
            onTeardown: (cb: () => void) => {
              teardownCb = cb
            },
          }),
      }
    },
  })
  openWindows.push(dom.window)
  return {
    window: dom.window,
    calls,
    updateModelContextCalls,
    teardown() {
      teardownCb?.()
    },
  }
}

async function settle(ms = 30): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

function navigate(window: DomWindow, hash: string): void {
  window.location.hash = hash
  window.dispatchEvent(new window.Event("hashchange"))
}

function el(window: DomWindow, id: string): DomElement {
  const found = window.document.getElementById(id)
  if (!found) throw new Error(`#${id} not found in rendered panel`)
  return found
}

function click(window: DomWindow, node: DomElement): void {
  node.dispatchEvent(new window.Event("click"))
}

function change(window: DomWindow, node: DomElement): void {
  node.dispatchEvent(new window.Event("change"))
}

afterEach(() => {
  while (openWindows.length) openWindows.pop()!.close()
  vi.restoreAllMocks()
})

describe("config app edit flows (real panel script, fake McpApp bridge)", () => {
  it("boots against a fake bridge and renders the wallets section by default", async () => {
    const panel = renderPanel({
      auth_profile_list: () =>
        ok({ profiles: [{ id: "p1", endpoint: "anthropic", method: "api-key", keyStatus: "stored", disabled: false }] }),
    })
    await settle(50)
    const cards = panel.window.document.querySelectorAll("#wallet-cards .card")
    expect(cards.length).toBe(1)
    expect(el(panel.window, "sec-wallets").classList.contains("active")).toBe(true)
  })

  it("calls config_set with the last known revision when a Defaults toggle is flipped", async () => {
    const panel = renderPanel({
      config_get: args => {
        if (args.section === "defaults") {
          return ok({
            revision: "rev-abc",
            path: "/tmp/config.json",
            keys: [
              {
                path: "defaults.langfuseTracing",
                value: false,
                effective: false,
                source: "config",
                apply: "restart",
                pendingRestart: false,
                writable: true,
              },
            ],
          })
        }
        return ok({ revision: "rev-abc", path: "/tmp/config.json", keys: [] })
      },
      config_set: args => ok({ ok: true, key: args.key, applied: "restart-required", revision: "rev-next" }),
    })
    await settle(50)
    navigate(panel.window, "#defaults")
    await settle(50)

    const checkbox = panel.window.document.querySelector('[data-cfg-auto="defaults.langfuseTracing"]')
    expect(checkbox).toBeTruthy()
    expect(checkbox!.checked).toBe(false)

    checkbox!.checked = true
    change(panel.window, checkbox!)
    await settle(50)

    const setCall = panel.calls.find(c => c.tool === "config_set")
    expect(setCall).toBeTruthy()
    expect(setCall!.args).toMatchObject({ key: "defaults.langfuseTracing", value: true, revision: "rev-abc" })
  })

  it("shows a stale_revision notice and reloads the section instead of applying the write", async () => {
    let configGetCalls = 0
    const panel = renderPanel({
      config_get: args => {
        if (args.section === "defaults") {
          configGetCalls += 1
          return ok({
            revision: "rev-1",
            path: "/tmp/config.json",
            keys: [
              {
                path: "defaults.langfuseTracing",
                value: false,
                effective: false,
                source: "config",
                apply: "restart",
                pendingRestart: false,
                writable: true,
              },
            ],
          })
        }
        return ok({ revision: "rev-1", path: "/tmp/config.json", keys: [] })
      },
      config_set: () => fail("config_set failed [stale_revision]: the config file changed since this revision was read."),
    })
    await settle(50)
    navigate(panel.window, "#defaults")
    await settle(50)
    expect(configGetCalls).toBe(1)

    const checkbox = panel.window.document.querySelector('[data-cfg-auto="defaults.langfuseTracing"]')!
    checkbox.checked = true
    change(panel.window, checkbox)
    await settle(50)

    expect(el(panel.window, "toast").textContent).toMatch(/changed elsewhere/i)
    // onStale reloads the WHOLE section (loadDefaults), a second config_get
    // for section "defaults" beyond the initial load.
    expect(configGetCalls).toBe(2)
  })

  it("renders a writable:false row as a disabled control with the reason in its title", async () => {
    const panel = renderPanel({
      config_get: args => {
        if (args.section === "defaults") {
          return ok({
            revision: "rev-1",
            path: "/tmp/config.json",
            keys: [
              {
                path: "daemon.port",
                value: 18790,
                effective: 18790,
                source: "config",
                apply: "restart",
                pendingRestart: false,
                writable: false,
              },
            ],
          })
        }
        return ok({ revision: "rev-1", path: "/tmp/config.json", keys: [] })
      },
    })
    await settle(50)
    navigate(panel.window, "#defaults")
    await settle(50)

    const input = panel.window.document.querySelector('[data-cfg-auto="daemon.port"]')
    expect(input).toBeTruthy()
    expect(input!.disabled).toBe(true)
    expect(input!.getAttribute("title")).toBeTruthy()
  })

  it("renders a select from row.enum, a bounded number input for an integer, and the row's label/help — all from config_get's own registry metadata", async () => {
    const panel = renderPanel({
      config_get: args => {
        if (args.section === "defaults") {
          return ok({
            revision: "rev-1",
            path: "/tmp/config.json",
            keys: [
              {
                path: "some.enum.field",
                value: "beta",
                effective: "beta",
                source: "config",
                apply: "hot",
                pendingRestart: false,
                writable: true,
                label: "Some enum field",
                help: "Pick one of three made-up modes.",
                section: "defaults",
                valueType: "enum",
                enum: ["alpha", "beta", "gamma"],
              },
              {
                path: "some.integer.field",
                value: 4,
                effective: 4,
                source: "config",
                apply: "hot",
                pendingRestart: false,
                writable: true,
                label: "Some integer field",
                help: "A bounded whole number.",
                section: "defaults",
                valueType: "integer",
                min: 0,
                max: 10,
              },
            ],
          })
        }
        return ok({ revision: "rev-1", path: "/tmp/config.json", keys: [] })
      },
    })
    await settle(50)
    navigate(panel.window, "#defaults")
    await settle(50)

    const sectionHtml = el(panel.window, "sec-defaults").innerHTML
    // label/help come straight off the row, not a humanized-path guess.
    expect(sectionHtml).toContain("Some enum field")
    expect(sectionHtml).toContain("Pick one of three made-up modes.")
    expect(sectionHtml).toContain("Some integer field")
    expect(sectionHtml).toContain("A bounded whole number.")

    // The select's options come from row.enum, not a hand-maintained table —
    // "gamma" was never hardcoded anywhere in the panel.
    const select = panel.window.document.querySelector('[data-cfg-auto="some.enum.field"]')
    expect(select).toBeTruthy()
    expect(select!.tagName).toBe("SELECT")
    expect(select!.innerHTML).toContain('value="alpha"')
    expect(select!.innerHTML).toContain('value="beta"')
    expect(select!.innerHTML).toContain('value="gamma"')

    // The integer control carries row.min/row.max as real HTML constraints.
    const numberInput = panel.window.document.querySelector('[data-cfg-auto="some.integer.field"]')
    expect(numberInput).toBeTruthy()
    expect(numberInput!.getAttribute("min")).toBe("0")
    expect(numberInput!.getAttribute("max")).toBe("10")
    expect(numberInput!.getAttribute("step")).toBe("1")
  })

  it("clears the credential field (DOM and JS variable) right after auth_profile_create submits, and never echoes it", async () => {
    const secret = "sk-super-secret-value"
    const panel = renderPanel({
      auth_profile_create: () => ok({ profile: { id: "new-wallet", endpoint: "anthropic", method: "api-key" } }),
    })
    await settle(50)
    navigate(panel.window, "#wallets")
    await settle(30)

    click(panel.window, el(panel.window, "wallet-add-toggle"))
    await settle(10)

    const idInput = el(panel.window, "wf-id")
    const endpointInput = el(panel.window, "wf-endpoint")
    const credentialInput = el(panel.window, "wf-credential")
    idInput.value = "new-wallet"
    endpointInput.value = "anthropic"
    credentialInput.value = secret

    click(panel.window, el(panel.window, "wf-submit"))
    // The field must be cleared SYNCHRONOUSLY on submit, before the async
    // auth_profile_create call even resolves.
    expect(credentialInput.value).toBe("")

    await settle(50)
    expect(credentialInput.value).toBe("")
    const createCall = panel.calls.find(c => c.tool === "auth_profile_create")
    expect(createCall?.args.credential).toBe(secret) // the daemon still needs it, once, in the request
    expect(JSON.stringify(panel.updateModelContextCalls)).not.toContain(secret)
  })

  it("blocks wallet delete client-side when a harness preset still references it, without calling auth_profile_delete", async () => {
    const panel = renderPanel({
      auth_profile_list: () =>
        ok({ profiles: [{ id: "p1", endpoint: "anthropic", method: "api-key", keyStatus: "stored", disabled: false }] }),
      harness_preset_list: () =>
        ok({
          presets: [
            { id: "pr1", harnessSlug: "claude-code", name: "Cheap", profileRef: "p1", defaultModel: "x", isDefault: true, profileDisabled: false },
          ],
        }),
      auth_profile_delete: () => ok({ deleted: true }),
    })
    await settle(50)

    const deleteBtn = panel.window.document.querySelector('[data-wallet-delete="p1"]')!
    click(panel.window, deleteBtn) // arm
    await settle(10)
    click(panel.window, deleteBtn) // confirm -> should be blocked
    await settle(30)

    expect(el(panel.window, "toast").textContent).toMatch(/cannot delete/i)
    expect(panel.calls.some(c => c.tool === "auth_profile_delete")).toBe(false)
  })

  it("deletes a wallet with no referencing preset after the second confirm click", async () => {
    const panel = renderPanel({
      auth_profile_list: () =>
        ok({ profiles: [{ id: "p1", endpoint: "anthropic", method: "api-key", keyStatus: "stored", disabled: false }] }),
      auth_profile_delete: () => ok({ deleted: true }),
    })
    await settle(50)

    const deleteBtn = panel.window.document.querySelector('[data-wallet-delete="p1"]')!
    click(panel.window, deleteBtn)
    await settle(10)
    click(panel.window, deleteBtn)
    await settle(30)

    expect(panel.calls.some(c => c.tool === "auth_profile_delete")).toBe(true)
    expect(panel.window.document.querySelector('[data-wallet-delete="p1"]')).toBeFalsy()
  })

  it("shows the remote_enable one-time reveal, then clears it from the DOM after navigating away and back", async () => {
    const bearer = "AGENTPROTO_BEARER_TOKEN_XYZ"
    const panel = renderPanel({
      remote_enable: () => ok({ publicUrl: "https://x.test", bearerToken: bearer, phoneUrl: `https://x.test/#token=${bearer}` }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    const enableBtn = el(panel.window, "remote-enable-btn")
    click(panel.window, enableBtn) // arm
    await settle(10)
    click(panel.window, enableBtn) // confirm
    await settle(50)

    expect(panel.window.document.body.innerHTML).toContain(bearer)
    expect(JSON.stringify(panel.updateModelContextCalls)).not.toContain(bearer)

    navigate(panel.window, "#wallets")
    await settle(30)
    navigate(panel.window, "#remote")
    await settle(30)

    expect(panel.window.document.body.innerHTML).not.toContain(bearer)
  })

  it("renders a pending pairing with its short code and confirms it", async () => {
    const fp = "abcdef0123456789abcdef0123456789"
    const panel = renderPanel({
      pair_pending: () => ok({ pending: [{ id: fp, fingerprint: fp, code: "abcdef01", name: "phone", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), rendezvous: "wss://rdv.example/v1" }] }),
      pair_confirm: () => ok({ ok: true, confirmed: fp }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    expect(panel.window.document.body.innerHTML).toContain("abcdef01")
    expect(panel.window.document.body.innerHTML).toContain("phone")

    const confirmBtn = panel.window.document.querySelector(`[data-pair-confirm="${fp}"]`) as DomElement
    expect(confirmBtn).toBeTruthy()
    click(panel.window, confirmBtn)
    await settle(30)
    expect(panel.calls.some(c => c.tool === "pair_confirm" && c.args.target === fp)).toBe(true)
  })

  it("shows the daemon's instructions when pairing confirmation requires proof", async () => {
    const fingerprint = "abcdef0123456789abcdef0123456789"
    const message = "Use `agentproto pair confirm <code>` on this machine or confirm from a paired device."
    const panel = renderPanel({
      pair_pending: () => ok({ pending: [{ id: fingerprint, fingerprint, code: "abcdef01", name: "Phone" }] }),
      pair_confirm: () => ok(fail(JSON.stringify({ error: "operator_proof_required", act: "device_pairing", message }))),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle()

    click(panel.window, panel.window.document.querySelector(`[data-pair-confirm="${fingerprint}"]`) as DomElement)
    await settle()
    expect(el(panel.window, "toast").textContent).toBe(message)
  })

  it("revoke-all leaves pending pairings untouched for confirm or decline", async () => {
    const fp = "abcdef0123456789abcdef0123456789"
    const panel = renderPanel({
      remote_status: () => ok({ enabled: true, publicUrl: "https://gw.trycloudflare.com", createdAt: "2026-11-01T00:00:00.000Z" }),
      pair_list: () => ok({ pairings: [{ name: "iPhone", fingerprint: "11111111111111111111111111111111", createdAt: "2026-11-02T00:00:00.000Z", lastSeen: "2026-11-03T00:00:00.000Z", rendezvous: "wss://rdv.example/v1" }] }),
      pair_pending: () => ok({ pending: [{ id: fp, fingerprint: fp, code: "abcdef01", name: "new-phone", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), rendezvous: "wss://rdv.example/v1" }] }),
      tunnel_list: () => ok({ tunnels: [{ id: "tun-1", label: "vite-preview", provider: "cloudflare-managed", targetPort: 5173, publicUrl: "https://relay.example.com", status: "active", createdAt: "2026-11-03T00:00:00.000Z" }] }),
      pair_confirm: () => ok({ ok: true, confirmed: fp }),
      pair_decline: () => ok({ ok: true, declined: fp }),
      pair_revoke: () => ok({ ok: true }),
      tunnel_delete: () => ok({ ok: true }),
      remote_disable: () => ok({ disabled: true }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    click(panel.window, el(panel.window, "remote-revoke-all-btn"))
    await settle(20)
    const input = el(panel.window, "remote-revoke-all-input") as DomElement & { value: string }
    input.value = "REVOKE"
    click(panel.window, el(panel.window, "remote-revoke-all-confirm"))
    await settle(80)

    expect(panel.calls.some(c => c.tool === "pair_confirm")).toBe(false)
    expect(panel.calls.some(c => c.tool === "pair_decline")).toBe(false)
    expect(panel.calls.some(c => c.tool === "pair_revoke")).toBe(true)
    expect(panel.calls.some(c => c.tool === "tunnel_delete")).toBe(true)
    expect(panel.calls.some(c => c.tool === "remote_disable")).toBe(true)
    // The pending row still renders after the reload.
    expect(panel.window.document.body.innerHTML).toContain("abcdef01")
    expect(el(panel.window, "toast").textContent).toMatch(/pending pairing\(s\) left/)
  })

  it("renders no tunnel phone link in the Remote section; Pair a phone is the phone entry", async () => {
    const bearer = "AGENTPROTO_BEARER_TOKEN_XYZ"
    const phoneUrl = "https://x.test/apps/@agentik/session-chat/ui#token=PHONE_ONLY"
    const panel = renderPanel({
      remote_enable: () => ok({ publicUrl: "https://x.test", bearerToken: bearer, phoneUrl }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    expect(panel.window.document.body.innerHTML).toContain("Pair a phone")

    const enableBtn = el(panel.window, "remote-enable-btn")
    click(panel.window, enableBtn) // arm
    await settle(10)
    click(panel.window, enableBtn) // confirm
    await settle(50)

    // The bearer (remote MCP clients) still shows; the tunnel phone link does not.
    expect(panel.window.document.body.innerHTML).toContain(bearer)
    expect(panel.window.document.body.innerHTML).not.toContain(phoneUrl)
    expect(panel.window.document.body.innerHTML).not.toContain("PHONE_ONLY")
    expect(panel.window.document.body.innerHTML).not.toContain("Phone link")
  })

  it("renders pairings, tunnels and the gateway in one Remote access table", async () => {
    const panel = renderPanel({
      remote_status: () => ok({ enabled: true, provider: "quick", publicUrl: "https://gw.trycloudflare.com", createdAt: "2026-11-01T00:00:00.000Z" }),
      pair_list: () => ok({ pairings: [{ name: "iPhone", fingerprint: "abcdef0123456789abcdef0123456789", createdAt: "2026-11-02T00:00:00.000Z", lastSeen: "2026-11-03T00:00:00.000Z", rendezvous: "wss://rdv.example/v1" }] }),
      tunnel_list: () => ok({ tunnels: [{ id: "tun-1", label: "vite-preview", provider: "cloudflare-managed", targetPort: 5173, publicUrl: "https://relay.example.com", hostname: "relay.example.com", root: "example.com", status: "active", createdAt: "2026-11-03T00:00:00.000Z" }] }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    const body = panel.window.document.body.innerHTML
    expect(body).toContain("Remote access")
    expect(body).toContain("remote gateway")
    expect(body).toContain("whole gateway")
    expect(body).toContain("iPhone")
    expect(body).toContain("vite-preview")
    expect(body).toContain("root example.com")
    expect(panel.window.document.querySelectorAll("[data-remote-row]")).toHaveLength(3)
  })

  it("each Remote access row revokes through the right tool and id", async () => {
    const panel = renderPanel({
      remote_status: () => ok({ enabled: true, publicUrl: "https://gw.trycloudflare.com", createdAt: "2026-11-01T00:00:00.000Z" }),
      pair_list: () => ok({ pairings: [{ name: "iPhone", fingerprint: "abcdef0123456789abcdef0123456789", createdAt: "2026-11-02T00:00:00.000Z", lastSeen: "2026-11-03T00:00:00.000Z", rendezvous: "wss://rdv.example/v1" }] }),
      tunnel_list: () => ok({ tunnels: [{ id: "tun-1", label: "vite-preview", provider: "cloudflare-managed", targetPort: 5173, publicUrl: "https://relay.example.com", status: "active", createdAt: "2026-11-03T00:00:00.000Z" }] }),
      pair_revoke: () => ok({ ok: true }),
      tunnel_delete: () => ok({ ok: true }),
      remote_disable: () => ok({ disabled: true }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    const clickRevoke = async (kind: string) => {
      const btn = panel.window.document.querySelector(`[data-remote-revoke-kind="${kind}"]`) as DomElement
      expect(btn).toBeTruthy()
      click(panel.window, btn)
      await settle(10)
      click(panel.window, btn)
      await settle(40)
    }

    await clickRevoke("pair")
    expect(panel.calls.some(c => c.tool === "pair_revoke" && c.args.target === "abcdef0123456789abcdef0123456789")).toBe(true)

    await clickRevoke("tunnel")
    expect(panel.calls.some(c => c.tool === "tunnel_delete" && c.args.tunnelId === "tun-1")).toBe(true)

    await clickRevoke("remote")
    expect(panel.calls.some(c => c.tool === "remote_disable")).toBe(true)
  })

  it("revoke-all requires the typed confirmation and then calls every revoke", async () => {
    const panel = renderPanel({
      remote_status: () => ok({ enabled: true, publicUrl: "https://gw.trycloudflare.com", createdAt: "2026-11-01T00:00:00.000Z" }),
      pair_list: () => ok({ pairings: [{ name: "iPhone", fingerprint: "abcdef0123456789abcdef0123456789", createdAt: "2026-11-02T00:00:00.000Z", lastSeen: "2026-11-03T00:00:00.000Z", rendezvous: "wss://rdv.example/v1" }] }),
      tunnel_list: () => ok({ tunnels: [{ id: "tun-1", label: "vite-preview", provider: "cloudflare-managed", targetPort: 5173, publicUrl: "https://relay.example.com", status: "active", createdAt: "2026-11-03T00:00:00.000Z" }] }),
      pair_revoke: () => ok({ ok: true }),
      tunnel_delete: () => ok({ ok: true }),
      remote_disable: () => ok({ disabled: true }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    click(panel.window, el(panel.window, "remote-revoke-all-btn"))
    await settle(20)
    const input = el(panel.window, "remote-revoke-all-input") as DomElement & { value: string }
    input.value = "nope"
    click(panel.window, el(panel.window, "remote-revoke-all-confirm"))
    await settle(20)
    expect(panel.calls.some(c => c.tool === "pair_revoke")).toBe(false)
    expect(panel.calls.some(c => c.tool === "tunnel_delete")).toBe(false)
    expect(panel.calls.some(c => c.tool === "remote_disable")).toBe(false)
    expect(el(panel.window, "toast").textContent).toMatch(/Type REVOKE/)

    input.value = "REVOKE"
    click(panel.window, el(panel.window, "remote-revoke-all-confirm"))
    await settle(80)
    expect(panel.calls.some(c => c.tool === "pair_revoke")).toBe(true)
    expect(panel.calls.some(c => c.tool === "tunnel_delete")).toBe(true)
    expect(panel.calls.some(c => c.tool === "remote_disable")).toBe(true)
  })

  it("clears a pending pairing offer reveal on host teardown", async () => {
    const offerUrl = "agentproto://pair?token=SUPER_SECRET_OFFER"
    const panel = renderPanel({
      pair_offer: () => ok({ url: offerUrl, fingerprint: "fp123", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    })
    await settle(50)
    navigate(panel.window, "#remote")
    await settle(30)

    click(panel.window, el(panel.window, "pair-offer-btn"))
    await settle(50)
    expect(panel.window.document.body.innerHTML).toContain(offerUrl)

    panel.teardown()
    expect(JSON.stringify(panel.updateModelContextCalls)).not.toContain("SUPER_SECRET_OFFER")
  })

  it("never sends any fake-response secret material to updateModelContext across a full session", async () => {
    const secret = "sk-live-do-not-leak"
    const bearer = "bearer-do-not-leak"
    const panel = renderPanel({
      auth_profile_create: () => ok({ profile: { id: "w", endpoint: "anthropic", method: "api-key" } }),
      remote_enable: () => ok({ publicUrl: "https://x.test", bearerToken: bearer }),
    })
    await settle(50)

    navigate(panel.window, "#wallets")
    await settle(20)
    click(panel.window, el(panel.window, "wallet-add-toggle"))
    await settle(10)
    el(panel.window, "wf-id").value = "w"
    el(panel.window, "wf-endpoint").value = "anthropic"
    el(panel.window, "wf-credential").value = secret
    click(panel.window, el(panel.window, "wf-submit"))
    await settle(50)

    navigate(panel.window, "#remote")
    await settle(30)
    const enableBtn = el(panel.window, "remote-enable-btn")
    click(panel.window, enableBtn)
    await settle(10)
    click(panel.window, enableBtn)
    await settle(50)

    const serialized = JSON.stringify(panel.updateModelContextCalls)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(bearer)
  })
})
